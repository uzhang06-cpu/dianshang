/** 商家选品 Demo 工具注册表。所有业务数据均来自本地 Demo Mock 数据。 */
const { Router } = require('express');
const dataService = require('../services/data-service');
const { LRU } = require('../services/cache');
const { logger } = require('../services/logger');

const router = Router();
const toolCache = new LRU({ max: 500, ttlMs: 15 * 60 * 1000 });
const CACHE_TTL = {
  get_merchant_profile: 60 * 60 * 1000,
  get_business_metrics: 10 * 60 * 1000,
  get_platform_trends: 10 * 60 * 1000,
  search_product_pool: 10 * 60 * 1000,
  check_product_risk: 5 * 60 * 1000,
  estimate_stock_plan: 0
};

const closedObject = (properties, required = []) => ({
  type: 'object', properties, required, additionalProperties: false
});

const SCHEMAS = {
  get_merchant_profile: closedObject({
    includePreferences: { type: 'boolean', description: '是否包含长期选品偏好，默认 true' },
    includeHistory: { type: 'boolean', description: '是否包含历史反馈，默认 false' }
  }),
  get_business_metrics: closedObject({
    includeCategoryBreakdown: { type: 'boolean', description: '是否包含品类表现拆分，默认 true' },
    includeOrderDetails: { type: 'boolean', description: '是否返回有限 Demo 订单明细，默认 false' },
    includeAfterSalesDetails: { type: 'boolean', description: '是否返回有限 Demo 售后明细，默认 false' },
    detailLimit: { type: 'integer', minimum: 1, maximum: 20, description: '订单和售后明细的最多返回条数，默认 10' }
  }),
  get_platform_trends: closedObject({
    category: { type: 'string', minLength: 1, description: '按品类精确筛选' },
    lifecycle: { type: 'string', enum: ['rising', 'stable', 'declining'] },
    minHeatIndex: { type: 'number', minimum: 0, maximum: 100 },
    limit: { type: 'integer', minimum: 1, maximum: 20 }
  }),
  search_product_pool: closedObject({
    query: { type: 'string', minLength: 1, description: '商品名称、品类或标签关键词' },
    category: { type: 'string', minLength: 1 },
    minGrossMarginRate: { type: 'number', minimum: 0, maximum: 1 },
    maxSupplierLeadDays: { type: 'integer', minimum: 1, maximum: 365 },
    maxCompetitionIndex: { type: 'number', minimum: 0, maximum: 100 },
    returnRisk: { type: 'string', enum: ['low', 'medium', 'high'] },
    excludeHighRisk: { type: 'boolean' },
    sortBy: { type: 'string', enum: ['trendScore', 'grossMarginRate', 'estimatedMonthlySales', 'competitionIndex', 'supplierLeadDays'] },
    sortOrder: { type: 'string', enum: ['asc', 'desc'] },
    limit: { type: 'integer', minimum: 1, maximum: 50 }
  }),
  check_product_risk: closedObject({
    productId: { type: 'string', pattern: '^P-PHONE-[0-9]{3}$', description: '手机候选商品 ID' }
  }, ['productId']),
  estimate_stock_plan: closedObject({
    productId: { type: 'string', pattern: '^P-PHONE-[0-9]{3}$' },
    targetDays: { type: 'integer', minimum: 7, maximum: 90, description: '目标备货覆盖天数' },
    safetyFactor: { type: 'number', minimum: 1, maximum: 2, description: '安全库存系数，默认 1.2' }
  }, ['productId', 'targetDays'])
};

function demoEnvelope(payload) {
  const meta = dataService.getMerchantDemoData().meta;
  return { isDemo: true, disclaimer: meta.disclaimer, ...payload };
}

function compare(actual, operator, threshold) {
  if (operator === 'lt') return actual < threshold;
  if (operator === 'gt') return actual > threshold;
  if (operator === 'eq') return actual === threshold;
  if (operator === 'containsAny') return Array.isArray(actual) && threshold.some(value => actual.includes(value));
  return false;
}

const TOOLS = [
  {
    name: 'get_merchant_profile', label: '获取商家画像',
    description: '读取 Demo 商家画像、经营约束和长期选品偏好。',
    params: SCHEMAS.get_merchant_profile.properties, enabled: true,
    execute: async ({ includePreferences = true, includeHistory = false }) => demoEnvelope({
      profile: dataService.getMerchantProfile(),
      ...(includePreferences ? { longTermPreferences: dataService.getLongTermPreferences() } : {}),
      ...(includeHistory ? { historicalFeedback: dataService.getHistoricalFeedback() } : {})
    })
  },
  {
    name: 'get_business_metrics', label: '获取经营指标',
    description: '读取 Demo 手机商家最近30天经营指标、订单和售后汇总；可按需返回有限明细。',
    params: SCHEMAS.get_business_metrics.properties, enabled: true,
    execute: async ({ includeCategoryBreakdown = true, includeOrderDetails = false, includeAfterSalesDetails = false, detailLimit = 10 }) => {
      const metrics = { ...dataService.getBusinessMetrics() };
      const orders = dataService.getOrders();
      const afterSales = dataService.getAfterSales();
      const completedOrders = orders.filter(item => item.status === 'completed');
      metrics.orderSummary = {
        orderCount: orders.length,
        completedOrderCount: completedOrders.length,
        refundedOrderCount: orders.filter(item => item.status === 'refunded').length,
        paidAmount: Number(orders.reduce((total, item) => total + item.paidAmount, 0).toFixed(2))
      };
      metrics.afterSalesSummary = {
        afterSalesCount: afterSales.length,
        refundCount: afterSales.filter(item => item.type === 'refund').length,
        processingCount: afterSales.filter(item => item.status === 'processing').length,
        refundAmount: Number(afterSales.filter(item => item.type === 'refund').reduce((total, item) => total + item.amount, 0).toFixed(2))
      };
      if (!includeCategoryBreakdown) delete metrics.categoryPerformance;
      if (includeOrderDetails) metrics.orderDetails = orders.slice(0, detailLimit);
      if (includeAfterSalesDetails) metrics.afterSalesDetails = afterSales.slice(0, detailLimit);
      return demoEnvelope({ metrics });
    }
  },
  {
    name: 'get_platform_trends', label: '获取平台趋势',
    description: '按品类、生命周期和热度筛选 Demo 平台趋势。',
    params: SCHEMAS.get_platform_trends.properties, enabled: true,
    execute: async ({ category, lifecycle, minHeatIndex, limit = 10 }) => {
      const trends = dataService.getPlatformTrends({ category, lifecycle, minHeatIndex }).slice(0, limit);
      return demoEnvelope({ count: trends.length, trends });
    }
  },
  {
    name: 'search_product_pool', label: '搜索候选商品池',
    description: '按关键词、品类、毛利、交期、竞争度和风险筛选 Demo 候选商品。',
    params: SCHEMAS.search_product_pool.properties, enabled: true,
    execute: async (args) => {
      const products = dataService.searchProductPool(args);
      return demoEnvelope({ count: products.length, products });
    }
  },
  {
    name: 'check_product_risk', label: '检查商品风险',
    description: '依据 Demo 风险规则检查指定候选商品，输出命中项和风险等级。',
    params: SCHEMAS.check_product_risk.properties, enabled: true,
    execute: async ({ productId }) => {
      const product = dataService.getProduct(productId);
      if (!product) return { error: `未找到 Demo 商品 ${productId}` };
      const normalized = {
        ...product,
        productId: product.productId || product.skuId,
        riskTags: product.riskTags || [],
        grossMarginRate: product.grossMarginRate ?? ((product.salePrice && product.costPrice) ? (product.salePrice - product.costPrice) / product.salePrice : undefined),
        supplierLeadDays: product.supplierLeadDays ?? 5,
        minimumOrderQuantity: product.minimumOrderQuantity ?? 1,
        returnRisk: product.returnRisk || (product.afterSalesRate > 0.08 || product.refundRate > 0.06 ? 'high' : product.afterSalesRate > 0.05 ? 'medium' : 'low')
      };
      const hits = dataService.getRiskRules().filter(rule => compare(normalized[rule.field], rule.operator, rule.threshold));
      const rank = { none: 0, low: 1, medium: 2, high: 3 };
      const riskLevel = hits.reduce((level, item) => rank[item.severity] > rank[level] ? item.severity : level, 'none');
      return demoEnvelope({ product: { productId: normalized.productId, name: normalized.name }, riskLevel, passed: riskLevel !== 'high', hits });
    }
  },
  {
    name: 'estimate_stock_plan', label: '估算试销备货',
    description: '基于 Demo 月销、起订量、可售库存和商家容量估算试销备货量与成本。',
    params: SCHEMAS.estimate_stock_plan.properties, enabled: true,
    execute: async ({ productId, targetDays, safetyFactor = 1.2 }) => {
      const product = dataService.getProduct(productId);
      if (!product) return { error: `未找到 Demo 商品 ${productId}` };
      const profile = dataService.getMerchantProfile();
      const preferences = dataService.getLongTermPreferences();
      const monthlySales = product.estimatedMonthlySales ?? product.monthlySales ?? 0;
      const supplyPrice = product.supplyPrice ?? product.costPrice ?? 0;
      const availableStock = product.availableStock ?? 0;
      const minimumOrderQuantity = product.minimumOrderQuantity ?? 1;
      const demand = Math.ceil(monthlySales / 30 * targetDays * safetyFactor);
      const capped = Math.min(demand || minimumOrderQuantity, availableStock || demand || minimumOrderQuantity, preferences.maximumTrialStockUnits, profile.supplyCapability.warehouseCapacityUnits);
      const recommendedUnits = capped < minimumOrderQuantity ? minimumOrderQuantity : capped;
      const warnings = [];
      if (recommendedUnits > preferences.maximumTrialStockUnits) warnings.push('供应商起订量超过商家 Demo 单品试销上限');
      if (availableStock && recommendedUnits > availableStock) warnings.push('供应商 Demo 可售库存不足');
      return demoEnvelope({ productId: product.productId || product.skuId, targetDays, safetyFactor, recommendedUnits, estimatedPurchaseCost: Number((recommendedUnits * supplyPrice).toFixed(2)), expectedSellThroughDays: monthlySales ? Math.ceil(recommendedUnits / (monthlySales / 30)) : null, warnings });
    }
  }
];

function validate(schema, value, path = 'args') {
  const errors = [];
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${path} 必须是对象`];
    const allowed = new Set(Object.keys(schema.properties || {}));
    if (schema.additionalProperties === false) Object.keys(value).filter(key => !allowed.has(key)).forEach(key => errors.push(`${path}.${key} 不允许`));
    (schema.required || []).filter(key => value[key] === undefined).forEach(key => errors.push(`${path}.${key} 必填`));
    Object.entries(value).forEach(([key, item]) => { if (schema.properties[key]) errors.push(...validate(schema.properties[key], item, `${path}.${key}`)); });
    return errors;
  }
  if (schema.type === 'string' && typeof value !== 'string') errors.push(`${path} 必须是字符串`);
  if (schema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) errors.push(`${path} 必须是数字`);
  if (schema.type === 'integer' && !Number.isInteger(value)) errors.push(`${path} 必须是整数`);
  if (schema.type === 'boolean' && typeof value !== 'boolean') errors.push(`${path} 必须是布尔值`);
  if (errors.length) return errors;
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} 必须是 ${schema.enum.join('/')} 之一`);
  if (schema.minLength && value.length < schema.minLength) errors.push(`${path} 长度不足`);
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path} 格式不正确`);
  if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} 不能小于 ${schema.minimum}`);
  if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} 不能大于 ${schema.maximum}`);
  return errors;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

async function executeTool(name, args) {
  const tool = TOOLS.find(item => item.name === name && item.enabled);
  if (!tool) return { error: `工具 ${name} 不存在或已禁用` };
  const cleanArgs = args === undefined ? {} : args;
  const validationErrors = validate(SCHEMAS[name], cleanArgs);
  if (validationErrors.length) return { error: '参数校验失败', details: validationErrors };
  const cacheKey = `${name}:${stableStringify(cleanArgs)}`;
  const ttl = CACHE_TTL[name] || 0;
  if (ttl > 0) {
    const cached = toolCache.get(cacheKey);
    if (cached !== undefined) {
      logger.info('tool.cache_hit', { name });
      return cached;
    }
  }
  try {
    const result = await tool.execute(cleanArgs);
    if (ttl > 0 && result && !result.error) toolCache.set(cacheKey, result, ttl);
    return result;
  } catch (error) {
    return { error: error.message };
  }
}

function getEnabledToolsDesc() {
  return TOOLS.filter(item => item.enabled).map(item => `- ${item.name}(${JSON.stringify(item.params)}): ${item.description}`).join('\n');
}
function getToolsSchema() {
  return TOOLS.filter(item => item.enabled).map(item => ({ type: 'function', function: { name: item.name, description: item.description, parameters: SCHEMAS[item.name] } }));
}
function formatToolResult(name, result) {
  if (!result || result.error) return `[工具 ${name} 失败] ${result?.error || 'unknown error'}${result?.details ? `：${result.details.join('；')}` : ''}`;
  const header = `[${name}｜Demo 模拟数据]`;
  if (name === 'search_product_pool') return `${header} 共 ${result.count} 个候选\n${result.products.map(item => `- ${item.productId} ${item.name}｜毛利 ${(item.grossMarginRate * 100).toFixed(1)}%｜趋势 ${item.trendScore}｜月销估算 ${item.estimatedMonthlySales}`).join('\n') || '无匹配商品'}`;
  if (name === 'get_platform_trends') return `${header} 共 ${result.count} 条趋势\n${result.trends.map(item => `- ${item.category}/${item.keyword}｜热度 ${item.heatIndex}｜30天增长 ${(item.growthRate30d * 100).toFixed(1)}%`).join('\n') || '无匹配趋势'}`;
  if (name === 'check_product_risk') return `${header} ${result.product.productId} ${result.product.name}｜风险 ${result.riskLevel}｜${result.passed ? '可进入后续评估' : '需人工核验'}\n${result.hits.map(item => `- [${item.severity}] ${item.name}：${item.message}`).join('\n') || '- 未命中规则'}`;
  if (name === 'estimate_stock_plan') return `${header} ${result.productId}｜建议 ${result.recommendedUnits} 件｜采购成本约 ¥${result.estimatedPurchaseCost}｜预计覆盖 ${result.expectedSellThroughDays} 天${result.warnings.length ? `\n注意：${result.warnings.join('；')}` : ''}`;
  return `${header}\n${JSON.stringify(result, null, 2)}`;
}

router.get('/', (req, res) => res.json(TOOLS.map(({ execute, ...rest }) => ({ ...rest, schema: SCHEMAS[rest.name] }))));
router.get('/:name', (req, res) => {
  const tool = TOOLS.find(item => item.name === req.params.name);
  if (!tool) return res.status(404).json({ error: '工具不存在' });
  const { execute, ...rest } = tool;
  res.json({ ...rest, schema: SCHEMAS[tool.name] });
});
router.patch('/:name', (req, res) => {
  const tool = TOOLS.find(item => item.name === req.params.name);
  if (!tool) return res.status(404).json({ error: '工具不存在' });
  if (typeof req.body.enabled === 'boolean') tool.enabled = req.body.enabled;
  if (typeof req.body.description === 'string' && req.body.description.trim()) tool.description = req.body.description.trim();
  const { execute, ...rest } = tool;
  res.json({ message: '更新成功', tool: rest });
});
router.post('/test', async (req, res) => {
  const { name, args } = req.body || {};
  res.json({ tool: name, args, result: await executeTool(name, args) });
});

module.exports = { TOOLS, executeTool, getEnabledToolsDesc, getToolsSchema, formatToolResult, SCHEMAS, toolCache, router };
