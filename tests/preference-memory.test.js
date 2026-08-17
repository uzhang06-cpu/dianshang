const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEMO_MERCHANT_ID,
  createInMemoryRepository,
  createPreferenceMemory,
} = require('../services/preference-memory');

function createService() {
  let tick = 0;
  return createPreferenceMemory({
    repository: createInMemoryRepository(),
    now: () => new Date(`2026-08-15T00:00:${String(tick++).padStart(2, '0')}.000Z`),
  });
}

test('ensureDemoProfile creates one fixed demo merchant and exposes no internal fields', async () => {
  const memory = createService();

  const first = await memory.ensureDemoProfile();
  const second = await memory.ensureDemoProfile();
  const publicProfile = await memory.getPublicProfile();

  assert.equal(first.merchantId, DEMO_MERCHANT_ID);
  assert.equal(second.merchantId, DEMO_MERCHANT_ID);
  assert.equal(publicProfile.merchantId, DEMO_MERCHANT_ID);
  assert.equal(publicProfile.isDemo, true);
  assert.ok(Array.isArray(publicProfile.preferences));
  assert.equal(Object.hasOwn(publicProfile, '_id'), false);
});

test('manual preferences are confirmed by default and can be updated and deleted', async () => {
  const memory = createService();
  const created = await memory.upsertManual({
    category: '毛利', key: 'minimumGrossMarginRate', value: 0.35, label: '毛利率不低于 35%'
  });

  assert.equal(created.status, 'confirmed');
  assert.equal(created.source, 'manual');
  assert.equal(created.confidence, 1);

  const updated = await memory.update(created.id, { value: 0.4, label: '毛利率不低于 40%' });
  assert.equal(updated.value, 0.4);
  assert.equal((await memory.listConfirmed()).length, 1);

  await memory.delete(created.id);
  assert.deepEqual(await memory.listConfirmed(), []);
});

test('detectSuggestions only learns eligible durable preferences and never treats one-off budgets as long-term', async () => {
  const memory = createService();

  const suggestions = await memory.detectSuggestions({
    message: '以后选品优先保证毛利率不低于35%，不要再碰侵权风险高的款。'
  });
  const oneOff = await memory.detectSuggestions({
    message: '这次活动预算 2000 元。'
  });

  assert.equal(suggestions.length, 2);
  assert.deepEqual(suggestions.map(item => item.category).sort(), ['毛利', '风险']);
  assert.ok(suggestions.every(item => item.status === 'suggested' && item.source === 'conversation'));
  assert.deepEqual(oneOff, []);
});

test('repeated history of the same intent triggers one suggestion without a durable phrase', async () => {
  const memory = createService();
  const suggestions = await memory.detectSuggestions({
    history: [
      { role: 'user', content: '毛利率至少要 30%' },
      { role: 'assistant', content: '收到，我会按此评估。' },
      { role: 'user', content: '下一批也要保证毛利率至少 30%' },
    ]
  });

  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].category, '毛利');
  assert.equal(suggestions[0].key, 'minimumGrossMarginRate');
  assert.equal(suggestions[0].value, 0.3);
});

test('confirm and dismiss prevent repeated prompts, while context contains confirmed preferences only', async () => {
  const memory = createService();
  const [candidate] = await memory.detectSuggestions({ message: '以后优先选 29 到 79 元的价格带。' });
  const confirmed = await memory.confirm(candidate.id);

  assert.equal(confirmed.status, 'confirmed');
  assert.match(await memory.buildMemoryContext(), /29 到 79/);
  assert.deepEqual(await memory.detectSuggestions({ message: '以后优先选 29 到 79 元的价格带。' }), []);

  const [risk] = await memory.detectSuggestions({ message: '不要再碰侵权风险高的款。' });
  const dismissed = await memory.dismiss(risk.id);
  assert.equal(dismissed.status, 'disabled');
  assert.deepEqual(await memory.detectSuggestions({ message: '不要再碰侵权风险高的款。' }), []);
});

test('reset restores only the fixed demo seed preferences', async () => {
  const memory = createService();
  await memory.upsertManual({ category: '库存', key: 'maximumTrialStockUnits', value: 200, label: '试销库存不超过 200 件' });

  const reset = await memory.reset();
  assert.equal(reset.merchantId, DEMO_MERCHANT_ID);
  assert.deepEqual(await memory.listConfirmed(), []);
});
