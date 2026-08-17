/**
 * 本地数据服务：保留原教育 Demo API，并提供商家选品 Demo Mock 数据读取与筛选。
 */
const fs = require('fs');
const path = require('path');

const CACHE_TTL = 5 * 60 * 1000;
const LEGACY_DATA_PATH = path.join(__dirname, '../data/tools-data.json');
const MERCHANT_DATA_PATH = path.join(__dirname, '../data/merchant-demo.json');

let legacyCache = null;
let merchantCache = null;
let legacyLoadedAt = 0;
let merchantLoadedAt = 0;

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    console.error(`加载数据配置文件失败 (${path.basename(filePath)}):`, error.message);
    return fallback;
  }
}

function loadLegacyData() {
  return readJson(LEGACY_DATA_PATH, {
    orders: {}, schedules: {}, learningPaths: {}, discounts: {}, comfortTemplates: {}
  });
}

function loadMerchantData() {
  return readJson(MERCHANT_DATA_PATH, {
    meta: { dataType: 'DEMO_MOCK_DATA', isDemo: true, disclaimer: 'Demo 模拟数据加载失败' },
    merchantProfile: null,
    longTermPreferences: null,
    businessMetrics30d: null,
    inStoreSkus: [],
    orders: [],
    afterSales: [],
    platformTrends: [],
    candidateProducts: [],
    riskRules: [],
    historicalFeedback: []
  });
}

function getData() {
  const now = Date.now();
  if (!legacyCache || now - legacyLoadedAt > CACHE_TTL) {
    legacyCache = loadLegacyData();
    legacyLoadedAt = now;
  }
  return legacyCache;
}

function getMerchantDemoData() {
  const now = Date.now();
  if (!merchantCache || now - merchantLoadedAt > CACHE_TTL) {
    merchantCache = loadMerchantData();
    merchantLoadedAt = now;
  }
  return merchantCache;
}

function getOrder(orderId) { return getData().orders[orderId] || null; }
function getAllOrders() { return getData().orders; }
function getSchedule(subject) { return getData().schedules[subject] || null; }
function getAllSchedules() { return getData().schedules; }
function getLearningPath(level) { return getData().learningPaths[level] || getData().learningPaths.medium; }
function getDiscount(type) { return getData().discounts[type] || null; }
function getAllDiscounts() { return getData().discounts; }
function getComfortTemplate(emotion) { return getData().comfortTemplates[emotion] || getData().comfortTemplates.frustrated; }

function getMerchantProfile() { return getMerchantDemoData().merchantProfile; }
function getLongTermPreferences() { return getMerchantDemoData().longTermPreferences; }
function getBusinessMetrics() { return getMerchantDemoData().businessMetrics30d; }
function getInStoreSkus() { return getMerchantDemoData().inStoreSkus; }
function getOrders() { return getMerchantDemoData().orders; }
function getAfterSales() { return getMerchantDemoData().afterSales; }
function getRiskRules() { return getMerchantDemoData().riskRules; }
function getHistoricalFeedback() { return getMerchantDemoData().historicalFeedback; }
function getProduct(productId) {
  const data = getMerchantDemoData();
  return data.candidateProducts.find(item => item.productId === productId)
    || data.inStoreSkus.find(item => item.skuId === productId)
    || null;
}

function getPlatformTrends(filters = {}) {
  let rows = [...getMerchantDemoData().platformTrends];
  if (filters.category) rows = rows.filter(row => row.category === filters.category);
  if (filters.lifecycle) rows = rows.filter(row => row.lifecycle === filters.lifecycle);
  if (Number.isFinite(filters.minHeatIndex)) rows = rows.filter(row => row.heatIndex >= filters.minHeatIndex);
  return rows.sort((a, b) => b.heatIndex - a.heatIndex);
}

function searchProductPool(filters = {}) {
  const query = String(filters.query || '').trim().toLowerCase();
  let rows = [...getMerchantDemoData().candidateProducts];

  if (query) {
    rows = rows.filter(row => [row.name, row.category, ...(row.tags || [])].join(' ').toLowerCase().includes(query));
  }
  if (filters.category) rows = rows.filter(row => row.category === filters.category);
  if (Number.isFinite(filters.minGrossMarginRate)) rows = rows.filter(row => row.grossMarginRate >= filters.minGrossMarginRate);
  if (Number.isFinite(filters.maxSupplierLeadDays)) rows = rows.filter(row => row.supplierLeadDays <= filters.maxSupplierLeadDays);
  if (Number.isFinite(filters.maxCompetitionIndex)) rows = rows.filter(row => row.competitionIndex <= filters.maxCompetitionIndex);
  if (filters.returnRisk) rows = rows.filter(row => row.returnRisk === filters.returnRisk);
  if (filters.excludeHighRisk) rows = rows.filter(row => row.returnRisk !== 'high');

  const sortBy = filters.sortBy || 'trendScore';
  const sortable = new Set(['trendScore', 'grossMarginRate', 'estimatedMonthlySales', 'competitionIndex', 'supplierLeadDays']);
  const field = sortable.has(sortBy) ? sortBy : 'trendScore';
  const direction = filters.sortOrder === 'asc' ? 1 : -1;
  rows.sort((a, b) => direction * (a[field] - b[field]));

  const limit = Number.isInteger(filters.limit) ? Math.min(Math.max(filters.limit, 1), 50) : 10;
  return rows.slice(0, limit);
}

function reloadData() {
  legacyCache = loadLegacyData();
  merchantCache = loadMerchantData();
  legacyLoadedAt = merchantLoadedAt = Date.now();
  return legacyCache;
}

module.exports = {
  getOrder, getAllOrders, getSchedule, getAllSchedules, getLearningPath,
  getDiscount, getAllDiscounts, getComfortTemplate, getData,
  getMerchantDemoData, getMerchantProfile, getLongTermPreferences,
  getBusinessMetrics, getInStoreSkus, getOrders, getAfterSales,
  getPlatformTrends, searchProductPool, getProduct, getRiskRules,
  getHistoricalFeedback, reloadData, CACHE_TTL
};
