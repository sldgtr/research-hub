import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { isFresh } from './intent.mjs';
import { reviewAt } from './maintenance.mjs';

function required(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new TypeError(`Invalid ${field}`);
  return value.trim();
}

function positive(id, field) {
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError(`Invalid ${field}`);
  return id;
}

const normalize = s => s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const questionKey = s => normalize(s).replace(/[?。!]+$/u, '').trim();
const forceReason = '本轮要求重查原文，确认后再绑定证据';
const now = () => new Date().toISOString();

function publicSource(source) {
  const u = URL.parse(source?.url);
  if (!u || !['http:', 'https:'].includes(u.protocol) || u.username || u.password) return false;
  const host = u.hostname.replace(/\.$/, '');
  return host.includes('.') && !host.includes(':') &&
    !/(^|\.)(localhost|local|internal)$/.test(host) &&
    !/^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(host);
}

function evidenceError(topic, facts, ids) {
  for (const id of ids) {
    const fact = facts.get(id);
    if (!fact) return `Unknown fact #${id}`;
    if (fact.scope !== topic.scope || fact.version !== topic.version)
      return `Fact #${id} outside scope/version`;
    if (fact.status !== 'current') return `Fact #${id} is ${fact.status}`;
    if (!fact.sources?.some(publicSource)) return `Fact #${id} lacks a public source`;
  }
  return '';
}

function detail(topic) {
  const { questions, brief } = topic;
  const answered = questions.filter(q => q.state === 'answered').length;
  const total = questions.length;
  const state = questions.some(q => ['open', 'review'].includes(q.state)) ? 'active'
    : answered < total ? 'blocked' : brief ? 'complete' : 'summarize';
  return { ...topic, state, answered, total };
}

export class Topics {
  #db;
  #store;

  constructor(dataDir, store) {
    this.#store = store;
    this.#db = new DatabaseSync(join(dataDir, 'research.sqlite'));
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS topics (
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL, version TEXT NOT NULL,
        title TEXT NOT NULL, titleKey TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        brief TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        UNIQUE(scope,version,titleKey)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS topic_questions (
        id INTEGER PRIMARY KEY, topicId INTEGER NOT NULL REFERENCES topics(id),
        question TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open',
        answer TEXT NOT NULL DEFAULT '', factIds TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL DEFAULT ''
      ) STRICT;
      CREATE INDEX IF NOT EXISTS topic_order ON topic_questions(topicId,id);
      CREATE TABLE IF NOT EXISTS topic_rechecks (
        questionId INTEGER PRIMARY KEY REFERENCES topic_questions(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS topic_checks (
        questionId INTEGER PRIMARY KEY REFERENCES topic_questions(id),
        checkedAt INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS topic_waiting (
        questionId INTEGER PRIMARY KEY REFERENCES topic_questions(id),
        lastFactId INTEGER NOT NULL
      ) STRICT;
    `);
  }

  // A read may permanently mark an answer for review. Hold the writer lock
  // while Store reads its own connection so evidence cannot change mid-batch.
  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const facts = new Map(this.#store.list().map(f => [f.id, f]));
      const result = fn(facts);
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #saveQuestion(q, checked = false) {
    // A check belongs to this exact answer and evidence binding.
    if (checked) {
      this.#db.prepare('INSERT OR REPLACE INTO topic_checks VALUES (?,?)').run(q.id, Date.now());
    } else {
      this.#db.prepare('DELETE FROM topic_checks WHERE questionId=?').run(q.id);
    }
    this.#db.prepare(`UPDATE topic_questions SET state=?,answer=?,factIds=?,reason=? WHERE id=?`)
      .run(q.state, q.answer, JSON.stringify(q.factIds), q.reason, q.id);
    this.#db.prepare(q.fresh?'INSERT OR IGNORE INTO topic_rechecks VALUES (?)':
      'DELETE FROM topic_rechecks WHERE questionId=?').run(q.id);
    if(q.state==='blocked') {
      const {last}=this.#db.prepare('SELECT COALESCE(MAX(id),0) AS last FROM facts').get();
      this.#db.prepare('INSERT OR REPLACE INTO topic_waiting VALUES (?,?)').run(q.id,last);
      q.lastFactId=last;
    }else{
      this.#db.prepare('DELETE FROM topic_waiting WHERE questionId=?').run(q.id);
      delete q.lastFactId;
    }
  }

  #advance(topic, brief = '') {
    topic.updatedAt = now();
    topic.brief = brief;
    topic.revision++;
    this.#db.prepare('UPDATE topics SET revision=?,updatedAt=?,brief=? WHERE id=?')
      .run(topic.revision, topic.updatedAt, brief, topic.id);
  }

  #load(id, facts) {
    const row = this.#db.prepare(`SELECT id,scope,version,title,revision,brief,createdAt,updatedAt
      FROM topics WHERE id=?`).get(positive(id, 'topicId'));
    if (!row) throw new Error('Unknown topic');
    const questions = this.#db.prepare(`SELECT id,question,state,answer,factIds,reason,
      EXISTS(SELECT 1 FROM topic_rechecks WHERE questionId=topic_questions.id) AS fresh,
      (SELECT checkedAt FROM topic_checks WHERE questionId=topic_questions.id) AS checkedAt,
      (SELECT lastFactId FROM topic_waiting WHERE questionId=topic_questions.id) AS lastFactId
      FROM topic_questions WHERE topicId=? ORDER BY id`).all(id)
      .map(({fresh,lastFactId,...q}) => ({ ...q, factIds: JSON.parse(q.factIds),
        ...(fresh?{fresh:true}:{}),...(q.state==='blocked'?{lastFactId:lastFactId??0}:{}) }));
    const topic = { ...row, questions };
    let changed = false;
    const time = Date.now();
    for (const q of questions) {
      const { checkedAt } = q;
      delete q.checkedAt;
      if (q.state !== 'answered' && q.state !== 'review') continue;
      const reason = evidenceError(topic, facts, q.factIds);
      if (q.state === 'review') {
        if (!q.fresh) q.reason = reason || 'Rebind evidence to confirm this answer';
      } else if (reason) {
        Object.assign(q, { state: 'review', answer: '', reason });
        this.#saveQuestion(q);
        changed = true;
      } else {
        // Checks made before a fact entered its expiry window cannot cover it.
        const due = q.factIds.map(id => reviewAt(facts.get(id))).filter(at => at <= time);
        if (due.length || isFresh(q.question) || isFresh(topic.title))
          q.needsRefresh = checkedAt === null || due.some(at => at > checkedAt);
      }
    }
    if (changed) this.#advance(topic);
    return topic;
  }

  #add(topic, values) {
    const seen = new Set(topic.questions.map(q => questionKey(q.question)));
    for (const value of values) {
      const question = required(value, 'question');
      const key = questionKey(question);
      if (!key) throw new Error('Question must contain a subject');
      if (seen.has(key)) continue;
      if (seen.size >= 16) throw new Error('Maximum 16 questions');
      seen.add(key);
      const { lastInsertRowid: id } = this.#db.prepare(
        'INSERT INTO topic_questions(topicId,question) VALUES(?,?)').run(topic.id, question);
      topic.questions.push({ id, question, state: 'open', answer: '', factIds: [], reason: '' });
    }
  }

  start({ scope, version, title, questions, append = [], needs = [], fresh = false }) {
    scope = required(scope, 'scope');
    version = required(version, 'version');
    title = required(title, 'title');
    if (!Array.isArray(questions) || !questions.length) throw new Error('Questions required');
    return this.#transaction(facts => {
      const key = normalize(title);
      const existing = this.#db.prepare('SELECT id FROM topics WHERE scope=? AND version=? AND titleKey=?')
        .get(scope, version, key);
      let topic;
      if (existing) {
        topic = this.#load(existing.id, facts);
      } else {
        const time = now();
        const { lastInsertRowid: id } = this.#db.prepare(`INSERT INTO topics
          (scope,version,title,titleKey,createdAt,updatedAt) VALUES(?,?,?,?,?,?)`)
          .run(scope, version, title, key, time, time);
        topic = this.#load(id, facts);
      }
      // A partial brief can still have outstanding checks. Resume those on retry.
      const timed = topic.questions.filter(q => q.needsRefresh !== undefined);
      const restart = !fresh && topic.brief && timed.length && timed.every(q => !q.needsRefresh);
      if (restart) {
        this.#db.prepare('DELETE FROM topic_checks WHERE questionId IN (SELECT id FROM topic_questions WHERE topicId=?)')
          .run(topic.id);
      }
      const initial = topic.questions.length;
      this.#add(topic, existing ? append : questions);
      if (existing) {
        const extra = needs.filter(k=>!topic.questions.some(q=>normalize(q.question).includes(normalize(k))));
        this.#add(topic, extra.map(k=>k+'的适用条件和依据是什么？'));
      }
      let changed = topic.questions.length !== initial;
      // A forced check survives restarts. Do not restart the same round on a retry.
      const pending = topic.questions.some(q => q.fresh);
      if (fresh || pending) for (const [i,q] of topic.questions.entries()) {
        if (q.fresh || (pending && i < initial)) continue;
        Object.assign(q,{state:'review',answer:'',reason:forceReason,fresh:true});
        this.#saveQuestion(q);
        changed = true;
      }
      if (existing && (changed || restart)) this.#advance(topic, changed ? '' : topic.brief);
      return detail(this.#load(topic.id, facts));
    });
  }

  get(id) { return this.#transaction(facts => detail(this.#load(id, facts))); }

  list() {
    return this.withSnapshot((all, topics) => topics);
  }

  // Keep the same writer reservation across revalidation, Wiki and review export.
  withSnapshot(fn) {
    let failure;
    const result = this.#transaction(facts => {
      const topics = this.#db.prepare('SELECT id FROM topics ORDER BY id DESC')
        .all().map(({ id }) => detail(this.#load(id, facts)));
      // The files are derivatives. A failed export must not roll back invalidations.
      try { return fn([...facts.values()], topics, this.#db); }
      catch (err) { failure = err; }
    });
    if (failure) throw failure;
    return result;
  }

  update({ topicId, revision, answers = [], blocks = [], addQuestions = [], reopen = [], brief }) {
    if (![answers, blocks, addQuestions, reopen].every(Array.isArray))
      throw new TypeError('Expected arrays for question operations');
    return this.#transaction(facts => {
      const topic = this.#load(topicId, facts);
      if (topic.revision !== positive(revision, 'revision'))
        throw new Error('Topic revision conflict. Read the topic again.');
      const initial = topic.questions.length;
      const touched = new Set();
      const change = (id, state, answer = '', factIds = [], reason = '', checked = false) => {
        const q = topic.questions.find(q => q.id === positive(id, 'questionId'));
        if (!q) throw new Error('Unknown question in topic');
        if (touched.has(id)) throw new Error('Duplicate question operation');
        touched.add(id);
        if (state === 'answered') delete q.fresh;
        Object.assign(q, { state, answer, factIds, reason });
        this.#saveQuestion(q, checked);
      };
      const continuingCheck=topic.questions.some(q=>q.fresh);
      for (const { questionId, answer, factIds, checkedNow } of answers) {
        if (topic.questions.some(q=>q.id===questionId && q.fresh) && checkedNow!==true)
          throw new Error('请先重查原文并在该答案中标明 checkedNow=true。');
        if (!Array.isArray(factIds) || !factIds.length) throw new Error('factIds required');
        const ids = [...new Set(factIds.map(id => positive(id, 'factId')))];
        const reason = evidenceError(topic, facts, ids);
        if (reason) throw new Error(reason);
        change(questionId, 'answered', required(answer, 'answer'), ids, '', checkedNow === true);
      }
      for (const { questionId, reason } of blocks)
        change(questionId, 'blocked', '', [], required(reason, 'reason'));
      for (const id of reopen) {
        if(topic.questions.some(q=>q.id===id && q.fresh)) change(id, 'review', '', [], forceReason);
        else change(id, 'open');
      }
      this.#add(topic, addQuestions);
      if (continuingCheck) for(const q of topic.questions.slice(initial)){
        Object.assign(q,{state:'review',reason:forceReason,fresh:true});
        this.#saveQuestion(q);
      }
      if (!touched.size && topic.questions.length === initial && brief === undefined)
        throw new Error('Empty update');
      if (brief !== undefined) {
        brief = required(brief, 'brief');
        if (topic.questions.some(q => q.state !== 'answered'))
          throw new Error('All questions must be answered before saving a brief');
      }
      this.#advance(topic, brief);
      return detail(this.#load(topic.id, facts));
    });
  }

  close() { this.#db.close(); }
}
