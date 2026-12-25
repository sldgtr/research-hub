import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';

const scope = { scope: '规则', version: '2024' };
const source = { url: 'https://example.org/rules', title: '手册', excerpt: '原文', kind: 'book', origin: 'p3' };
const input = { ...scope, key: '恢复', claim: '长休恢复生命值', tags: ['HP', '血量'], sources: [source], ttlDays: 1 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'research-store-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { store, dir };
}

test('拒绝无出处、无效替换和越界依赖', t => {
  const { store } = fixture(t);
  for (const sources of [undefined, [], [{}], [{url:'  '}]])
    assert.throws(() => store.save({ ...input, sources }), /source/i);
  const { id } = store.save(input);
  for (const change of [{ version:'2014' }, { scope:'别处' }, { dependsOn:[999] }])
    assert.throws(() => store.save({ ...input, replace:true, dependsOn:[id], ...change }), /dependency/);
  assert.deepEqual(store.list(), [store.get(id)]);
  assert.equal(store.get(999), null);
});

test('相同结论合并来源，中文、别名及版本隔离', t => {
  const { store } = fixture(t);
  const fact = store.save({ ...input, sources:[source, {...source, url:source.url+'#p3'}] });
  assert.deepEqual(fact.sources, [source]);
  const merged = store.save({ ...input, tags:['治疗'], sources:[{...source, url:'file:///manual.pdf'}] });
  assert.equal(merged.id, fact.id);
  assert.equal(merged.sources.length, 2);
  store.save({ ...input, version:'2014', claim:'其他版本' });
  store.save({ ...input, scope:'其他', claim:'其他范围' });
  for (const query of ['生命值', '长休 血量', 'ｈｐ', '治疗', '恢复'])
    assert.deepEqual(store.search({ ...scope, query }), [merged]);
  assert.deepEqual(store.search({ ...scope, query:'未知' }), []);
  assert.throws(() => store.search({ scope:scope.scope }));
  assert.deepEqual(JSON.parse(JSON.stringify(merged)), merged);
});

test('冲突双方停用、替换保留历史，旧依赖不自动改指', t => {
  const { store } = fixture(t);
  const a = store.save(input);
  const b = store.save({ ...input, key:'计算', dependsOn:[a.id] });
  const conflict = store.save({ ...input, claim:'相反结论' });
  assert.equal(conflict.status, 'disputed');
  assert.equal(store.get(a.id).status, 'disputed');
  assert.equal(store.get(b.id).status, 'stale');
  const revised = store.save({ ...input, claim:'修订', replace:true });
  assert.equal(revised.status, 'current');
  assert.equal(store.get(a.id).supersededBy, revised.id);
  assert.equal(store.get(conflict.id).status, 'superseded');
  assert.equal(store.get(b.id).status, 'stale');
  assert.deepEqual(store.search({...scope, query:'恢复'}), [revised, store.get(b.id)]);
  assert.equal(store.list().length, 4);
});

test('到期瞬间多级依赖失效，搜索保留过期标记', t => {
  t.mock.timers.enable({ apis:['Date'], now:1700000000000 });
  const { store } = fixture(t);
  const a = store.save(input);
  const b = store.save({ ...input, key:'b', ttlDays:2, dependsOn:[a.id] });
  const c = store.save({ ...input, key:'c', ttlDays:2, dependsOn:[b.id] });
  assert.equal(c.status, 'current');
  t.mock.timers.tick(86400000);
  assert.equal(store.get(a.id).status, 'expired');
  assert.equal(store.search(scope).find(f => f.id === a.id).expired, true);
  assert.deepEqual(store.get(c.id).invalidDependencies, [b.id]);
  assert.equal(store.get(c.id).status, 'stale');
});

test('反馈追加留痕，重复保存及重新打开后仍待核', t => {
  const { store, dir } = fixture(t);
  const writer = new Store(dir);
  let id;
  try {
    id = writer.save(input).id;
    writer.feedback({id, note:'页码错误'});
    writer.feedback({id, note:'请复核'});
    writer.save(input);
  } finally { writer.close(); }
  const reader = new Store(dir);
  try {
    const fact = reader.get(id);
    assert.equal(fact.status, 'pending');
    assert.deepEqual(fact.feedback.map(f => f.note), ['页码错误','请复核']);
    assert.equal(store.save({ ...input, key:'关联', dependsOn:[id] }).status, 'stale');
  } finally { reader.close(); }
});

test('旧事实过期不会压住有效证据，待核可显式重新确认', t => {
  t.mock.timers.enable({apis:['Date'],now:1700000000000});
  const {store}=fixture(t);
  const old=store.save(input);
  const newer={...input,claim:'另一结果',ttlDays:2};
  const next=store.save(newer);
  assert.equal(next.status,'disputed');
  t.mock.timers.tick(86400000);
  assert.equal(store.get(old.id).status,'expired');
  assert.equal(store.get(next.id).status,'current');
  store.feedback({id:next.id,note:'复查'});
  assert.equal(store.save(newer).status,'pending');
  assert.equal(store.save({...newer,replace:true}).status,'current');
  assert.equal(store.get(next.id).feedback.length,1);
});
