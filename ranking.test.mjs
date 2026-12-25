import test from 'node:test';
import assert from 'node:assert/strict';
import { rankCandidates } from './ranking.mjs';

const row = (id, key, claim = '', tags = []) => Object.freeze({
  id, key, claim, tags: Object.freeze(tags), status: 'pending',
});
const ids = (rows, query) => rankCandidates(rows, query).map(r => r.fact.id);

test('长问句保留中文术语，键优先于别名和正文，不改待核状态', () => {
  const fact = row(1, '生命值恢复', '长休恢复生命值', ['HP']);
  const rows = Object.freeze([row(3, '治疗', '生命值恢复'), row(2, '治疗', '', ['生命值恢复']), fact]);
  const result = rankCandidates(rows, '请帮我查一下，长休之后的生命值恢复到底是怎么计算的？');
  assert.deepEqual(result.map(r => r.fact.id), [1, 2, 3]);
  assert.equal(result[0].fact, fact);
  assert.ok(result[0].matched.includes('生命值恢复'));
  assert.ok(result[0].score > result[1].score);
  assert.deepEqual(ids(rows, 'Ｈｐ'), [1]);
});

test('英文别名忽略大小写、宽度及内部空格，有单词边界', () => {
  const rows = [row(1, '图像服务', '', ['Open AI']), row(2, 'CHAIR')];
  assert.deepEqual(ids(rows, '请问ＯＰＥＮＡＩ怎么用'), [1]);
  assert.deepEqual(ids([row(3, 'OpenAI')], 'open ai'), [3]);
  assert.deepEqual(ids([row(4, 'AI')], 'chair'), []);
});

test('数字、型号前缀、变体、版本都必须吻合', () => {
  const rows = ['RTX 4090', 'RTX 4090 Ti', 'RTX 40900', 'RTX 4080', 'RX 4090']
    .map((key, i) => row(i, key, '显卡功耗'));
  assert.deepEqual(ids(rows, 'ＲＴＸ４０９０ 显卡功耗多少？'), [0]);
  assert.deepEqual(ids(rows, 'rtx-4090ti'), [1]);
  assert.deepEqual(ids(rows, 'RTX 4070 显卡功耗'), []);
  assert.deepEqual(ids([row(1, '规则 5.10'), row(2, '规则 5.1')], '规则５．１'), [2]);
});

test('虚词、无关句、空查询没有线索', () => {
  const rows = [row(1, '长休', '现在可以恢复生命值', ['HP'])];
  for (const q of ['', '请问这个现在可以吗？', '明天可以去哪里看电影？', 'what is this?']) {
    assert.deepEqual(ids(rows, q), []);
  }
});

test('同分按编号倒序，最多八条', () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(i, '长休'));
  assert.deepEqual(ids(rows, '长休'), [9, 8, 7, 6, 5, 4, 3, 2]);
});
test('正文提及其他型号不覆盖键，连续后缀不可截断', () => {
  const rows = [row(1, 'RTX4080', '比RTX4090便宜'), row(2, 'RTX4090D'),
    row(3, 'RTX4090 Ti'), row(4, 'RTX4090 Ti Super')];
  assert.deepEqual(ids(rows, 'RTX4090'), []);
  assert.deepEqual(ids(rows, 'RTX4090D'), [2]);
  assert.deepEqual(ids(rows, '4090 Ti'), [3]);
  assert.deepEqual(ids(rows, 'RTX4090Ti Super'), [4]);
});

test('短术语可以单独查询，长问句不靠孤立双字正文召回', () => {
  const rows = [row(1, '恢复', '长休恢复生命值')];
  assert.deepEqual(ids(rows, '长休'), [1]);
  assert.deepEqual(ids(rows, '生命起源在哪里'), []);
});

test('独立型号数字只匹配完整数字，不匹配正文价格或其他变体', () => {
  const rows = [row(1, 'RTX4090'), row(2, 'RTX40900'), row(3, 'RTX4090 Ti'), row(4, '报价', '4090元')];
  assert.deepEqual(ids(rows, '４０９０'), [1]);
});
