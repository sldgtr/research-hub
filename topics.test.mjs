import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Topics } from './topics.mjs';
import { Store } from './store.mjs';

const context = { scope: '规则', version: '2024' };
const input = { ...context, title: 'Ａ   B', questions: ['Question', ' question '] };
const fact = { ...context, key: 'Question', claim: 'answer', sources: [{ url: 'https://example.org' }] };
const update = (t, changes) => ({ topicId: t.id, revision: t.revision, ...changes });
const answer = (t, ...factIds) => ({ questionId: t.questions[0].id, answer: '原答案', factIds });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'research-topics-'));
  const store = new Store(dir);
  const topics = new Topics(dir, store);
  t.after(() => {
    topics.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { dir, store, topics };
}

function child(dir, expression) {
  return ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
    import { Topics } from './topics.mjs';
    import { Store } from './store.mjs';
    const store = new Store(process.argv[1]);
    const topics = new Topics(process.argv[1], store);
    try { console.log(JSON.stringify(${expression})); }
    catch (e) { console.log(JSON.stringify(e.message)); }
    finally { topics.close(); store.close(); }
  `, dir];
}

test('跨进程重开保留原问题与进度，按版本隔离，不自动答题', t => {
  const { dir, store, topics } = fixture(t);
  const f = store.save(fact);
  const a = topics.start(input);
  assert.equal(a.total, 1);
  assert.equal(a.state, 'active');
  const b = topics.update(update(a, { answers: [answer(a, f.id)] }));
  assert.equal(b.state, 'summarize');
  const args = { ...input, title: 'a b', questions: ['另一个问题'] };
  const result = execFileSync(process.execPath, child(dir, `topics.start(${JSON.stringify(args)})`),
    { cwd: import.meta.dirname, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), b);
  const other = topics.start({ ...args, version: '2014' });
  assert.notEqual(other.id, a.id);
  assert.deepEqual(topics.list(), [other, b]);
  assert.throws(() => topics.update(update(b, { reopen: [other.questions[0].id] })), /Unknown/);
});

test('两个进程竞争同一 revision 仅一次成功', async t => {
  const { dir, topics } = fixture(t);
  const a = topics.start(input);
  const results = await Promise.all(['甲', '乙'].map(async question => {
    const args = update(a, { addQuestions: [question] });
    const { stdout } = await promisify(execFile)(process.execPath,
      child(dir, `topics.update(${JSON.stringify(args)})`), { cwd: import.meta.dirname });
    return JSON.parse(stdout);
  }));
  const winner = topics.get(a.id);
  assert.equal(winner.total, 2);
  assert.equal(winner.revision, a.revision + 1);
  assert.deepEqual(results.find(r => r.id), winner);
  assert.match(results.find(r => !r.id), /revision/);
});

test('问题状态优先级，重开和修改均清空总结', t => {
  const { store, topics } = fixture(t);
  const f = store.save(fact);
  let a = topics.start(input);
  const questionId = a.questions[0].id;
  a = topics.update(update(a, { blocks: [{ questionId, reason: '资料缺失' }], addQuestions: ['新题'] }));
  assert.equal(a.state, 'active');
  const second = { ...answer(a, f.id), questionId: a.questions[1].id };
  a = topics.update(update(a, { answers: [second] }));
  assert.equal(a.state, 'blocked');
  assert.equal(a.answered, 1);
  assert.throws(() => topics.update(update(a, { brief: '提前' })), /answered/);
  a = topics.update(update(a, { answers: [answer(a, f.id)], brief: '完成' }));
  assert.equal(a.state, 'complete');
  a = topics.update(update(a, { answers: [{ ...second, answer: '修订' }] }));
  assert.equal(a.brief, '');
  a = topics.update(update(a, { brief: '新总结' }));
  a = topics.update(update(a, { reopen: [questionId] }));
  assert.equal(a.brief, '');
  assert.deepEqual(a.questions[0], { id: questionId, question: 'Question', state: 'open',
    answer: '', factIds: [], reason: '' });
});

for (const status of ['expired', 'disputed', 'pending', 'superseded', 'stale']) {
  test(`${status} 使答案及总结失效，必须重新绑定`, t => {
    const { store, topics } = fixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const base = store.save({ ...fact, key: 'base' });
    const f = store.save({ ...fact, dependsOn: [base.id], ttlDays: 2 });
    const a = topics.start(input);
    const b = topics.update(update(a, { answers: [answer(a, base.id, f.id)], brief: '原总结' }));
    if (status === 'expired') t.mock.timers.tick(3 * 86400000);
    if (status === 'disputed') store.save({ ...fact, claim: 'different', ttlDays: 1 });
    if (status === 'pending') store.feedback({ id: f.id, note: '待查' });
    if (status === 'superseded') store.save({ ...fact, replace: true });
    if (status === 'stale') {
      const dep = store.save({ ...fact, key: '另一依赖' });
      const derived = store.save({ ...fact, dependsOn: [dep.id] });
      topics.update(update(b, { answers: [answer(a, base.id, derived.id)], brief: '原总结' }));
      store.feedback({ id: dep.id, note: '待查' });
    }
    const [c] = topics.list();
    assert.equal(c.state, 'active');
    assert.equal(c.answered, 0);
    assert.equal(c.brief, '');
    const q = c.questions[0];
    assert.equal(q.state, 'review');
    assert.equal(q.answer, '');
    assert.equal(q.factIds.length, 2);
    assert.match(q.reason, new RegExp(status));
    assert.deepEqual(topics.get(a.id), c);
    assert.throws(() => topics.update(update(c, { answers: [answer(a, ...q.factIds)] })));
    if (status === 'disputed') {
      t.mock.timers.tick(86400001);
      assert.equal(store.get(f.id).status, 'current');
      assert.equal(topics.get(a.id).questions[0].state, 'review');
      assert.equal(topics.update(update(c, { answers: [answer(a, f.id)] })).state, 'summarize');
    }
  });
}

test('无效证据、越界、重复操作、空更新与超限都回滚', t => {
  const { store, topics } = fixture(t);
  const many = Array.from({ length: 17 }, (_, i) => String(i));
  for (const questions of [[], many, [' ']]) assert.throws(() => topics.start({ ...input, questions }));
  assert.deepEqual(topics.list(), []);
  const a = topics.start(input);
  const f = store.save(fact);
  const id = a.questions[0].id;
  const answers = [answer(a, f.id)];
  for (const changes of [{}, { addQuestions: ['QUESTION'] }, { answers, reopen: [id] },
    { answers, blocks: [{ questionId: id, reason: '无' }] }, { answers, addQuestions: many },
    { answers, addQuestions: ['新题'], brief: '提前' }, { answers, reopen: [99] },
    { revision: 0, answers }, { answers: [answer(a)] }, { answers: [answer(a, 0)] },
    { answers: [answer(a, f.id, 999)] }, { blocks: [{ questionId: id, reason: ' ' }] }])
    assert.throws(() => topics.update(update(a, changes)));
  for (const patch of [{ scope: '其他' }, { version: '2014' },
    ...['file:///private', 'http://127.0.0.1', 'https://u:p@example.org'].map(url =>
      ({ key: url, sources: [{ url }] }))]) {
    const bad = store.save({ ...fact, ...patch });
    assert.throws(() => topics.update(update(a, { answers: [answer(a, f.id, bad.id)] })));
  }
  assert.throws(() => topics.get(999));
  assert.deepEqual(topics.get(a.id), a);
  assert.equal(topics.update(update(a, { addQuestions: many.slice(0, 15) })).total, 16);
});
