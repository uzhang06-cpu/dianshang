'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { heuristicPerceive, parsePriceBand, parsePriority, parseExclude } = require('../agent/perceive');

test('给价格带 → 新品选品，无澄清，解析出区间', () => {
  const r = heuristicPerceive('想补一款3000左右的走量机');
  assert.equal(r.scenario, '新品选品');
  assert.equal(r.clarify, null);
  assert.ok(r.priceBand && r.priceBand.min < 3000 && r.priceBand.max > 3000);
  assert.ok(r.priorities.includes('高周转'));
});

test('不给价格带 → 触发可点选澄清（不反问文字）', () => {
  const r = heuristicPerceive('帮我选品');
  assert.equal(r.scenario, '新品选品');
  assert.ok(r.clarify);
  assert.equal(r.clarify.field, 'priceBand');
  assert.ok(Array.isArray(r.clarify.options) && r.clarify.options.length >= 3);
});

test('配件类需求不问价位段，直接选品', () => {
  const r = heuristicPerceive('推荐高毛利的手机配件');
  assert.equal(r.scenario, '新品选品');
  assert.equal(r.clarify, null);
});

test('区间与语义档解析', () => {
  assert.deepEqual(parsePriceBand('2000-3500 中端'), { min: 2000, max: 3500 });
  assert.deepEqual(parsePriceBand('3000以内'), { min: 0, max: 3000 });
  assert.ok(parsePriceBand('高端旗舰').min >= 3500);
  assert.ok(parsePriceBand('不限，看机会').max > 100000);
});

test('优先项与排除项解析', () => {
  assert.ok(parsePriority('优先周转和毛利').includes('高周转'));
  assert.ok(parsePriority('优先周转和毛利').includes('高毛利'));
  assert.ok(parseExclude('不要海外版').includes('海外版/非国行'));
});

test('多场景意图识别', () => {
  assert.equal(heuristicPerceive('帮我给SKU-PHONE-001备货14天').scenario, '活动备货');
  assert.equal(heuristicPerceive('星曜X12为什么卖不动').scenario, '经营诊断');
  assert.equal(heuristicPerceive('这款能不能上架，有没有合规风险').scenario, '风险合规');
  assert.equal(heuristicPerceive('你能做什么').scenario, '功能与能力');
  // 通用经营问题兜底到经营咨询，而不是被怼回
  assert.equal(heuristicPerceive('新品试销一般看什么指标').scenario, '经营咨询');
});

test('历史里给过价位则不再澄清', () => {
  const r = heuristicPerceive('再帮我看看', [{ role: 'user', content: '想要2000-3500的' }]);
  assert.equal(r.clarify, null);
  assert.deepEqual(r.priceBand, { min: 2000, max: 3500 });
});
