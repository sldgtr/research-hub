import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

function required(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new TypeError(`Invalid ${field}`);
  return value.trim();
}

function uniqueSources(sources) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('Sources required');
  const seen = new Map();
  for (const source of sources) {
    const url = required(source?.url, 'source URL');
    let identity = url;
    if (/^https?:/i.test(url)) {
      const parsed = new URL(url);
      parsed.hash = '';
      identity = parsed.href;
    }
    if (!seen.has(identity)) seen.set(identity, { ...source, url });
  }
  return [...seen.values()];
}

const normalize = s => s.normalize('NFKC').toLowerCase();
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

export class Store {
  #db;

  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true });
    this.#db = new DatabaseSync(join(dataDir, 'research.sqlite'));
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS facts (
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL, version TEXT NOT NULL,
        key TEXT NOT NULL, claim TEXT NOT NULL, tags TEXT NOT NULL,
        sources TEXT NOT NULL, dependsOn TEXT NOT NULL,
        createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL,
        supersededBy INTEGER REFERENCES facts(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS lookup ON facts(scope, version, key);
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY, factId INTEGER NOT NULL REFERENCES facts(id),
        note TEXT NOT NULL, createdAt TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS notes ON feedback(factId, id);
    `);
  }

  #write(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  // Dependencies always point to earlier IDs. One ordered pass propagates invalidity.
  #read(scope, version) {
    const scoped = scope !== undefined;
    const now = Date.now();
    const rows = this.#db.prepare(`
      SELECT f.*, EXISTS (
        SELECT 1 FROM facts other WHERE other.scope=f.scope AND other.version=f.version
          AND other.key=f.key AND other.supersededBy IS NULL AND other.claim<>f.claim
          AND other.expiresAt > ?
      ) AS disputed,
      (SELECT json_group_array(json_object('note',note,'createdAt',createdAt) ORDER BY id)
         FROM feedback WHERE factId=f.id) AS feedback
      FROM facts f ${scoped ? 'WHERE f.scope=? AND f.version=?' : ''} ORDER BY f.id
    `).all(new Date(now).toISOString(), ...(scoped ? [scope, version] : []));
    const facts = new Map();
    for (const row of rows) {
      const fact = { ...row };
      for (const field of ['tags','sources','dependsOn','feedback']) fact[field] = JSON.parse(row[field]);
      fact.expired = Date.parse(fact.expiresAt) <= now;
      fact.disputed = !fact.expired && !fact.supersededBy && Boolean(row.disputed);
      fact.invalidDependencies = fact.dependsOn.filter(id => facts.get(id)?.status !== 'current');
      if (fact.supersededBy) fact.status = 'superseded';
      else if (fact.feedback.length) fact.status = 'pending';
      else if (fact.disputed) fact.status = 'disputed';
      else if (fact.expired) fact.status = 'expired';
      else if (fact.invalidDependencies.length) fact.status = 'stale';
      else fact.status = 'current';
      facts.set(fact.id, fact);
    }
    return facts;
  }

  save({ scope, version, key, claim, tags = [], sources, ttlDays = 30, dependsOn = [], replace = false }) {
    scope = required(scope, 'scope');
    version = required(version, 'version');
    key = required(key, 'key');
    claim = required(claim, 'claim');
    sources = uniqueSources(sources);
    if (!Array.isArray(tags)) throw new TypeError('Invalid tags');
    tags = [...new Set(tags.map(tag => required(tag, 'tag')))];
    if (!Array.isArray(dependsOn) || !dependsOn.every(Number.isSafeInteger))
      throw new TypeError('Invalid dependsOn');
    dependsOn = [...new Set(dependsOn)].sort((a,b) => a-b);
    if (!Number.isFinite(ttlDays) || typeof replace !== 'boolean') throw new TypeError('Invalid ttlDays or replace');

    return this.#write(() => {
      const facts = this.#read(scope, version);
      for (const id of dependsOn) {
        if (!facts.has(id)) throw new Error(`Unknown dependency in scope/version: ${id}`);
      }
      const time = Date.now();
      const expiresAt = new Date(time + ttlDays * 86400000).toISOString();
      const deps = JSON.stringify(dependsOn);
      const existing = !replace && [...facts.values()].find(f =>
        !f.supersededBy && f.key === key && f.claim === claim && JSON.stringify(f.dependsOn) === deps);
      if (existing) {
        const mergedTags = [...new Set([...existing.tags, ...tags])];
        const mergedSources = uniqueSources([...sources, ...existing.sources]);
        // Adding aliases or repeating the same claim does not count as re-verification.
        this.#db.prepare('UPDATE facts SET tags=?, sources=? WHERE id=?')
          .run(JSON.stringify(mergedTags), JSON.stringify(mergedSources), existing.id);
        return this.get(existing.id);
      }
      const { lastInsertRowid: id } = this.#db.prepare(`
        INSERT INTO facts(scope,version,key,claim,tags,sources,dependsOn,createdAt,expiresAt)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(scope, version, key, claim, JSON.stringify(tags), JSON.stringify(sources),
             deps, new Date(time).toISOString(), expiresAt);
      if (replace) {
        this.#db.prepare(`UPDATE facts SET supersededBy=? WHERE scope=? AND version=?
          AND key=? AND id<>? AND supersededBy IS NULL`).run(id, scope, version, key, id);
      }
      return this.get(id);
    });
  }

  get(id) {
    const row = this.#db.prepare('SELECT scope, version FROM facts WHERE id=?').get(id);
    return row ? this.#read(row.scope, row.version).get(Number(id)) ?? null : null;
  }

  search({ scope, version, query = '' }) {
    const facts = this.#read(required(scope, 'scope'), required(version, 'version'));
    const words = normalize(query).trim().split(/[\s,，]+/u).filter(Boolean);
    const terms = words.map(word => {
      const segments = Array.from(segmenter.segment(word)).filter(s => s.isWordLike);
      return segments.length > 1 && /^\p{Script=Han}+$/u.test(word)
        ? segments.map(s => s.segment) : [word];
    });
    return [...facts.values()].filter(f => {
      if (f.supersededBy) return false;
      const fields = [f.key, f.claim, ...f.tags].map(normalize);
      return terms.every(parts => parts.every(part => fields.some(field => field.includes(part))));
    }).reverse();
  }

  feedback({ id, note }) {
    return this.#write(() => {
      if (!this.get(id)) throw new Error('Unknown fact');
      this.#db.prepare('INSERT INTO feedback(factId,note,createdAt) VALUES(?,?,?)')
        .run(id, required(note, 'note'), new Date().toISOString());
      return this.get(id);
    });
  }

  list() { return [...this.#read().values()].reverse(); }
  close() { this.#db.close(); }
}
