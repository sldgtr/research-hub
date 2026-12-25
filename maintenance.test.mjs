import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { Store } from './store.mjs';
import { buildQueue, writeReport } from './maintenance.mjs';
import { publishFile } from './publish-file.mjs';

test('Windows 文件占用可重试，永久故障有上限，其他错误立即抛出', () => {
  for (const [platform,code,expected] of [
    ['win32','EPERM',7], ['win32','ENOENT',1], ['linux','EACCES',1],
  ]) {
    const error=Object.assign(new Error('rename failed'),{code});
    let attempts=0;
    assert.throws(()=>publishFile('tmp','report',()=>{attempts++;throw error},platform),
      e=>e===error);
    assert.equal(attempts,expected);
  }
  let calls=0;
  publishFile('tmp','report',(from,to)=>{
    assert.deepEqual([from,to],['tmp','report']);
    if (++calls<3) throw Object.assign(new Error('busy'),{code:'EBUSY'});
  },'win32');
  assert.equal(calls,3);
});

const day = 86400000;
const now = Date.UTC(2026, 11, 25);
const iso = ms => new Date(ms).toISOString();
const fact = (id, extra = {}) => ({
  id, scope: '工具', version: '1', key: '键' + id, claim: '结论' + id,
  status: 'current', sources: [{ url: 'https://example.org/' }], tags: ['标签'],
  createdAt: iso(now - day), expiresAt: iso(now + day), ...extra,
});

test('Store 数据保留原状态，反馈优先，同时列出冲突、依赖和跨键重复', () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'review-'));
  const db = new Store(temp.path);
  try {
    const a = db.save(fact(1));
    const b = db.save(fact(2, { key: a.key }));
    const c = db.save(fact(3, { dependsOn: [a.id] }));
    const d = db.save(fact(4, { claim: a.claim }));
    const e = db.save(fact(5, { ttlDays: -1 }));
    db.feedback({ id: a.id, note: '核对' });
    const rows = db.list();
    const queue = buildQueue(rows);
    assert.deepEqual(queue.map(f => f.reason), ['pending','disputed','stale','expired','duplicate']);
    assert.deepEqual(queue.map(f => f.id), [a.id,b.id,c.id,e.id,d.id]);
    assert.deepEqual(queue.map(f => f.relatedIds), [[b.id,d.id],[a.id],[a.id],[],[a.id]]);
    assert.equal(queue.at(-1).status, 'current');
    assert.deepEqual(queue[0].links, [a.sources[0].url]);
    assert.ok(queue.every(f => /[一-龥]/.test(f.next) && Number.isFinite(f.priority)));
    queue[0].tags.push('改动');
    assert.deepEqual(rows, db.list());
  } finally { db.close(); }
});

test('按有效期最后 10% 且不超过七天预警，到期当刻转为 expired', () => {
  const rows = [1,2,3,4,5].map((id,i) => {
    const end = now + [day,day+1,7*day,7*day+1,0][i];
    return fact(id, { createdAt: iso(end - (i < 2 ? 10 : 100)*day), expiresAt: iso(end) });
  });
  assert.deepEqual(buildQueue(rows.reverse(), now).map(f => [f.id,f.reason]),
    [[5,'expired'],[1,'expiring'],[3,'expiring']]);
});

test('相同键、其他版本或范围、被取代的事实均不触发重复', () => {
  const rows = [{}, {key:'键1'}, {version:'2'}, {scope:'其他'}, {status:'superseded'}]
    .map((extra,i) => fact(i+1, { claim:'相同', ...extra }));
  assert.deepEqual(buildQueue(rows, now), []);
  rows.push(fact(6, { claim:'相同', expiresAt:iso(now+1) }));
  assert.deepEqual(buildQueue(rows, now).map(f => [f.id,f.reason,f.relatedIds]),
    [[6,'expiring',[1,2]], [1,'duplicate',[6]], [2,'duplicate',[6]]]);
});

test('报告保留 JSON 原文，Markdown 防注入，空队列覆盖旧内容', () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'review-'));
  const read = name => readFileSync(join(temp.path, name), 'utf8');
  const payload = '<script>\n- [ ] [恶意](javascript:alert(1))\r\n# 假标题';
  const queue = buildQueue([fact(1, { status:'pending', claim:payload, sources:[{url:payload}] })]);
  const summary = writeReport(temp.path, queue, 3);
  assert.deepEqual(JSON.parse(read('review.json')), queue);
  assert.deepEqual(JSON.parse(read('maintenance.json')), summary);
  assert.ok(Number.isFinite(Date.parse(summary.checkedAt)));
  assert.equal(summary.total, 3);
  assert.equal(summary.needsReview, 1);
  const md = read('review.md');
  assert.doesNotMatch(md, /<script>|\]\(javascript:|\n# 假标题/);
  assert.equal(md.match(/^- \[ \]/gm).length, 1);
  assert.throws(() => writeReport(temp.path, [1n], 1));
  assert.deepEqual(JSON.parse(read('review.json')), queue);
  writeReport(temp.path, [], 0);
  assert.deepEqual(JSON.parse(read('review.json')), []);
  assert.match(read('review.md'), /暂无待办/);
});

test('并发写入后，三份报告对应同一批记录且无临时文件', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'review-'));
  // Let every writer release the SQLite file before the temporary directory is
  // removed. A cleanup error must not obscure the original worker failure.
  const results = await Promise.allSettled([1,2,3,4].map(async count => {
    const queue = buildQueue(Array.from({ length:count }, (_,i) => fact(i+1, {status:'pending'})));
    const worker = new Worker(`
      const { workerData: { url, path, queue } } = require('node:worker_threads');
      const { writeReport } = require(url);
      for (let i = 0; i < 10; i++) writeReport(path, queue, queue.length);
    `, { eval:true, workerData:{ url:fileURLToPath(new URL('./maintenance.mjs', import.meta.url)),
      path:temp.path, queue } });
    assert.deepEqual(await once(worker, 'exit'), [0]);
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const read = name => readFileSync(join(temp.path, name), 'utf8');
  const count = JSON.parse(read('review.json')).length;
  assert.equal(JSON.parse(read('maintenance.json')).needsReview, count);
  assert.equal(read('review.md').match(/^- \[ \]/gm).length, count);
  assert.deepEqual(readdirSync(temp.path).sort(),['maintenance.json','research.sqlite','review.json','review.md']);
});

test('写报告过程中断，下一轮仍可重新获取 SQLite 锁', async()=>{
  using temp = mkdtempDisposableSync(join(tmpdir(), 'review-restart-'))
  const worker=new Worker(`
    const {workerData, parentPort}=require('node:worker_threads')
    const {DatabaseSync}=require('node:sqlite')
    const db=new DatabaseSync(workerData)
    db.exec('BEGIN IMMEDIATE')
    parentPort.postMessage('locked')
    setInterval(()=>{},10000)
  `,{eval:true,workerData:join(temp.path,'research.sqlite')})
  await once(worker,'message')
  await worker.terminate()
  assert.equal(writeReport(temp.path,[],0).needsReview,0)
})
