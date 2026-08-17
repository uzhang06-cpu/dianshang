const test = require('node:test');
const assert = require('node:assert/strict');

const dataService = require('../services/data-service');
const { TOOLS, SCHEMAS, executeTool, formatToolResult } = require('../tools');
const { SKILLS, applySkills } = require('../skills');

test('phone merchant demo data is marked, complete and internally linked', () => {
  const data = dataService.getMerchantDemoData();
  assert.equal(data.meta.isDemo, true);
  assert.match(data.meta.dataType, /DEMO/);
  assert.ok(data.meta.disclaimer.includes('Demo'));
  assert.match(data.merchantProfile.shopName, /手机/);
  assert.ok(data.inStoreSkus.length >= 3);
  assert.ok(data.candidateProducts.length >= 6);
  assert.ok(data.orders.length > 0);
  assert.ok(data.afterSales.length > 0);
  assert.ok(data.platformTrends.length > 0);
  assert.ok(data.riskRules.length > 0);
  assert.ok(data.candidateProducts.every(product => product.isDemo === true));
  const skuIds = new Set(data.inStoreSkus.map(item => item.skuId));
  assert.ok(data.orders.every(item => skuIds.has(item.skuId)));
  assert.ok(data.afterSales.every(item => data.orders.some(order => order.orderId === item.orderId)));
});

test('only the six merchant selection tools are registered with closed schemas', () => {
  const expected = [
    'get_merchant_profile', 'get_business_metrics', 'get_platform_trends',
    'search_product_pool', 'check_product_risk', 'estimate_stock_plan'
  ];
  assert.deepEqual(TOOLS.map(tool => tool.name), expected);
  for (const name of expected) {
    assert.equal(SCHEMAS[name].additionalProperties, false);
  }
});

test('tool runtime validation rejects unknown and malformed arguments', async () => {
  const extra = await executeTool('get_merchant_profile', { surprise: true });
  assert.equal(extra.error, '参数校验失败');
  assert.ok(extra.details.some(item => item.includes('不允许')));

  const malformed = await executeTool('check_product_risk', { productId: 'real-123' });
  assert.equal(malformed.error, '参数校验失败');
});

test('business metrics returns phone order and after-sales summaries by default', async () => {
  const result = await executeTool('get_business_metrics', {});

  assert.equal(result.isDemo, true);
  assert.equal(result.metrics.orderSummary.orderCount, 12);
  assert.equal(result.metrics.afterSalesSummary.afterSalesCount, 3);
  assert.equal(Object.hasOwn(result.metrics, 'orderDetails'), false);
  assert.equal(Object.hasOwn(result.metrics, 'afterSalesDetails'), false);
});

test('business metrics exposes finite demo details only when requested', async () => {
  const result = await executeTool('get_business_metrics', {
    includeOrderDetails: true, includeAfterSalesDetails: true, detailLimit: 2
  });

  assert.equal(result.metrics.orderDetails.length, 2);
  assert.equal(result.metrics.afterSalesDetails.length, 2);
  assert.ok(result.metrics.orderDetails.every(item => item.isDemo === true));
  assert.ok(result.metrics.afterSalesDetails.every(item => item.isDemo === true));
});

test('phone candidate search, risk check and stock estimate return demo results', async () => {
  const search = await executeTool('search_product_pool', {
    category: '智能手机', minGrossMarginRate: 0.08, excludeHighRisk: true, limit: 2
  });
  assert.equal(search.isDemo, true);
  assert.ok(search.products.length >= 1);
  assert.ok(search.products.every(item => item.category === '智能手机'));

  const risk = await executeTool('check_product_risk', { productId: 'P-PHONE-006' });
  assert.equal(risk.riskLevel, 'high');
  assert.equal(risk.passed, false);
  assert.ok(risk.hits.some(item => item.ruleId === 'R-PHONE-005'));

  const stock = await executeTool('estimate_stock_plan', { productId: 'P-PHONE-002', targetDays: 14 });
  assert.equal(stock.isDemo, true);
  assert.ok(stock.recommendedUnits >= 10);
  assert.ok(stock.estimatedPurchaseCost > 0);
  assert.match(formatToolResult('estimate_stock_plan', stock), /Demo 模拟数据/);
});

test('merchant skills trigger the appropriate selection modes', async () => {
  assert.deepEqual(SKILLS.map(skill => skill.name), [
    'merchant_tutorial', 'inventory_first', 'profit_first', 'risk_guard', 'new_product_selection'
  ]);
  const applied = await applySkills({ message: '我是新手，怎么做新品选品？还要关注库存、利润和合规风险' });
  assert.ok(applied.triggeredSkills.includes('merchant_tutorial'));
  assert.ok(applied.triggeredSkills.includes('inventory_first'));
  assert.ok(applied.triggeredSkills.includes('profit_first'));
  assert.ok(applied.triggeredSkills.includes('risk_guard'));
  assert.ok(applied.triggeredSkills.includes('new_product_selection'));
  assert.match(applied.systemAppend, /Demo/);
});
