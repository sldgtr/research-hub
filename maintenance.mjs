import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { publishFile } from './publish-file.mjs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const rules = {
  pending: [60, '待核反馈', '查看反馈并比对原文，核实后用同键替换旧记录。'],
  disputed: [50, '结论冲突', '对照同键记录的来源和适用条件，核实后按版本更正或拆分。'],
  stale: [40, '依赖失效', '先复查失效的依赖，再用有效编号重新核验并更新结论。'],
  expired: [30, '已过期', '重新查阅当前版本的原文，确认结论后再更新有效期。'],
  expiring: [20, '即将到期', '到期前核对来源和版本，确认仍然适用后再更新。'],
  duplicate: [10, '跨键重复', '比对相关记录的适用条件，确定主键并检查依赖后再合并。'],
};

function groupBy(rows, field) {
  return Map.groupBy(rows, f => JSON.stringify([f.scope, f.version, f[field]]));
}

export function reviewAt(fact) {
  const end = Date.parse(fact.expiresAt);
  return end - Math.min((end - Date.parse(fact.createdAt)) / 10, 7 * 86400000);
}

export function buildQueue(rows, now = Date.now()) {
  const active = rows.filter(f => !f.supersededBy && !['superseded', 'archived'].includes(f.status));
  const duplicates = new Map();
  for (const group of groupBy(active, 'claim').values()) {
    if (new Set(group.map(f => f.key)).size > 1)
      for (const f of group) duplicates.set(f.id, group.filter(g => g.key !== f.key).map(g => g.id));
  }
  const conflicts = new Map();
  for (const group of groupBy(active.filter(f => f.disputed || f.status === 'disputed'), 'key').values()) {
    for (const f of group) conflicts.set(f.id, group.filter(g => g.claim !== f.claim).map(g => g.id));
  }

  const queue = [];
  for (const f of active) {
    const { id, scope, version, key, claim, status, expiresAt } = f;
    const remaining = Date.parse(expiresAt) - now;
    let reason = status;
    if (status === 'current') {
      if (remaining <= 0) reason = 'expired';
      else if (now >= reviewAt(f)) reason = 'expiring';
      else if (duplicates.has(id)) reason = 'duplicate';
      else continue;
    }
    if (!Object.hasOwn(rules, reason)) continue;
    const [priority, , action] = rules[reason];
    const related = new Set([...(f.invalidDependencies ?? []), ...(conflicts.get(id) ?? []),
      ...(duplicates.get(id) ?? [])]);
    related.delete(id);
    const next = action + (duplicates.has(id) && reason !== 'duplicate' ? rules.duplicate[2] : '');
    queue.push({ id, scope, version, key, claim, status, expiresAt,
      links: (f.sources ?? []).map(s => s.url), tags: [...(f.tags ?? [])], reason, priority, next,
      relatedIds: [...related].sort((a,b) => a-b) });
  }
  return queue.sort((a,b) => b.priority - a.priority ||
    Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || a.id - b.id);
}

// Treat all stored content, including source URLs, as single-line plain text.
function md(value) {
  return String(value).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim()
    .replace(/[\\`*_{}[\]()#!|~$]/g, '\\$&')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function markdown(queue, summary) {
  const lines = ['# 复核清单', '', summary.checkedAt + '　共 ' + summary.total +
    ' 条，待复核 ' + queue.length + ' 条。', ''];
  if (!queue.length) lines.push('暂无待办。');
  for (const f of queue) {
    lines.push('- [ ] **' + rules[f.reason][1] + '**　#' + md(f.id) + '　' +
      [f.scope, f.version, f.key].map(md).join(' / '),
      '  - 结论　' + md(f.claim), '  - 到期　' + md(f.expiresAt),
      '  - 处理　' + md(f.next));
    if (f.relatedIds.length) lines.push('  - 相关编号　' + f.relatedIds.map(md).join('、'));
    for (const url of f.links) lines.push('  - 来源　' + md(url));
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

// SQLite releases this reservation if the process dies. A leftover staging directory
// can never block a future run. Read the source snapshot only after acquiring the lock.
export function writeReport(dataDir, queue, total, transaction) {
  mkdirSync(dataDir, { recursive: true });
  if (transaction && !transaction.isTransaction) throw Error('Missing snapshot transaction');
  const guard = transaction ? null : new DatabaseSync(join(dataDir,'research.sqlite'));
  let lock;
  try {
    guard?.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    lock=mkdtempSync(join(dataDir,'.maintenance-'));
    const summary = { checkedAt: new Date().toISOString(), total, needsReview: queue.length };
    const reports = [
      ['review.json', JSON.stringify(queue, null, 2) + '\n'],
      ['review.md', markdown(queue, summary)],
      ['maintenance.json', JSON.stringify(summary, null, 2) + '\n'],
    ];
    // Stage all three before publishing. Each rename is atomic, summary goes last.
    for (const [name, body] of reports)
      writeFileSync(join(lock, name), body, { flag: 'wx' });
    for (const [name] of reports) publishFile(join(lock, name), join(dataDir, name));
    return summary;
  } finally {
    guard?.close();
    if(lock)rmSync(lock, { recursive: true, force: true });
  }
}
