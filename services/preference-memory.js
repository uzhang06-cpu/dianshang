const crypto = require('crypto');

const DEMO_MERCHANT_ID = 'DEMO-MERCHANT-001';
const DEMO_SHOP_NAME = '星海手机数码专营店（Demo）';
const CATEGORIES = new Set(['品牌', '价格带', '生命周期', '周转', '毛利', '库存', '售后', '渠道版本', '风险']);
const DURABLE_PATTERN = /(以后|每次|一直|优先|不要再|通常)/;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function toDate(value) {
  return value instanceof Date ? value : new Date(value);
}

function makeId() {
  return crypto.randomUUID();
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function parsePercent(value) {
  const match = String(value).match(/(\d+(?:\.\d+)?)\s*%/);
  return match ? Number(match[1]) / 100 : null;
}

function createSeedProfile(now) {
  return {
    merchantId: DEMO_MERCHANT_ID,
    shopName: DEMO_SHOP_NAME,
    isDemo: true,
    preferences: [],
    createdAt: now,
    updatedAt: now,
  };
}

function createInMemoryRepository(initialProfile = null) {
  let profile = initialProfile ? clone(initialProfile) : null;
  return {
    async get(merchantId) {
      return profile && profile.merchantId === merchantId ? clone(profile) : null;
    },
    async save(nextProfile) {
      profile = clone(nextProfile);
      return clone(profile);
    },
    async remove(merchantId) {
      if (profile && profile.merchantId === merchantId) profile = null;
    },
  };
}

function createMongooseRepository(MerchantProfile) {
  return {
    async get(merchantId) {
      const document = await MerchantProfile.findOne({ merchantId }).lean();
      return document || null;
    },
    async save(profile) {
      const saved = await MerchantProfile.findOneAndUpdate(
        { merchantId: profile.merchantId },
        profile,
        { new: true, upsert: true, setDefaultsOnInsert: true, lean: true }
      );
      return saved;
    },
    async remove(merchantId) {
      await MerchantProfile.deleteOne({ merchantId });
    },
  };
}

function extractCandidates(text) {
  const message = normalizeText(text);
  const candidates = [];
  const add = (candidate) => {
    if (!candidate || !CATEGORIES.has(candidate.category)) return;
    if (!candidates.some(item => item.category === candidate.category && item.key === candidate.key && JSON.stringify(item.value) === JSON.stringify(candidate.value))) {
      candidates.push(candidate);
    }
  };

  const margin = parsePercent(message);
  if (margin !== null && /(毛利|利润)/.test(message)) {
    add({ category: '毛利', key: 'minimumGrossMarginRate', value: margin, label: `毛利率不低于 ${Math.round(margin * 100)}%` });
  }
  const price = message.match(/(?:价格带|客单价|售价)?\s*(\d+(?:\.\d+)?)\s*(?:元)?\s*(?:到|至|[-~—])\s*(\d+(?:\.\d+)?)\s*元?/);
  if (price && /(价格带|客单价|售价|元)/.test(message)) {
    add({ category: '价格带', key: 'preferredPriceBand', value: { min: Number(price[1]), max: Number(price[2]) }, label: `优先 ${price[1]} 到 ${price[2]} 元价格带` });
  }
  const stock = message.match(/(?:试销)?库存[^\d]*(\d+)\s*件?/);
  if (stock) add({ category: '库存', key: 'maximumTrialStockUnits', value: Number(stock[1]), label: `试销库存不超过 ${stock[1]} 件` });
  if (/(侵权|合规|高风险)/.test(message) && /(不要|避免|不碰|拒绝)/.test(message)) {
    add({ category: '风险', key: 'avoidHighRiskProducts', value: true, label: '避免侵权或高风险商品' });
  }
  if (/(低售后|售后少|降低售后)/.test(message)) add({ category: '售后', key: 'preferLowAfterSalesRisk', value: true, label: '优先低售后风险商品' });
  if (/(周转|动销)/.test(message)) {
    const days = message.match(/(\d+)\s*天/);
    if (days) add({ category: '周转', key: 'maximumTurnoverDays', value: Number(days[1]), label: `库存周转不超过 ${days[1]} 天` });
  }
  if (/(成熟期|成长期|衰退期|新品期)/.test(message)) {
    const lifecycle = message.match(/(成熟期|成长期|衰退期|新品期)/)[1];
    add({ category: '生命周期', key: 'preferredLifecycle', value: lifecycle, label: `优先 ${lifecycle} 商品` });
  }
  if (/(品牌|白牌)/.test(message)) {
    const brand = message.match(/(品牌|白牌)/)[1];
    add({ category: '品牌', key: 'preferredBrandType', value: brand, label: `优先 ${brand} 商品` });
  }
  if (/(渠道|版本)/.test(message)) {
    const version = message.match(/(?:渠道|版本)[：: ]*([^，。；;]+)/)?.[1];
    if (version) add({ category: '渠道版本', key: 'preferredChannelVersion', value: version.trim(), label: `优先渠道版本：${version.trim()}` });
  }
  return candidates;
}

function preferenceIdentity(preference) {
  return `${preference.category}:${preference.key}:${JSON.stringify(preference.value)}`;
}

function publicPreference(preference) {
  return {
    id: preference.id,
    category: preference.category,
    key: preference.key,
    value: clone(preference.value),
    label: preference.label,
    status: preference.status,
    source: preference.source,
    confidence: preference.confidence,
    evidence: [...preference.evidence],
    createdAt: toDate(preference.createdAt).toISOString(),
    updatedAt: toDate(preference.updatedAt).toISOString(),
  };
}

function createPreferenceMemory({ repository = createInMemoryRepository(), now = () => new Date() } = {}) {
  async function load() {
    return (await repository.get(DEMO_MERCHANT_ID)) || null;
  }
  async function save(profile) {
    profile.updatedAt = now();
    return repository.save(profile);
  }
  async function ensureDemoProfile() {
    const existing = await load();
    if (existing) return existing;
    const timestamp = now();
    return repository.save(createSeedProfile(timestamp));
  }
  async function getPublicProfile() {
    const profile = await ensureDemoProfile();
    return {
      merchantId: profile.merchantId,
      shopName: profile.shopName,
      isDemo: profile.isDemo,
      preferences: profile.preferences.map(publicPreference),
      createdAt: toDate(profile.createdAt).toISOString(),
      updatedAt: toDate(profile.updatedAt).toISOString(),
    };
  }
  async function listConfirmed() {
    const profile = await ensureDemoProfile();
    return profile.preferences.filter(item => item.status === 'confirmed').map(publicPreference);
  }
  async function buildMemoryContext() {
    const confirmed = await listConfirmed();
    if (!confirmed.length) return '';
    return `商家长期偏好（仅已确认）：\n${confirmed.map(item => `- ${item.label}`).join('\n')}`;
  }
  async function detectSuggestions({ message = '', history = [] } = {}) {
    const profile = await ensureDemoProfile();
    const messageText = normalizeText(message);
    const historyText = history.filter(item => !item.role || item.role === 'user').map(item => normalizeText(item.content)).filter(Boolean);
    const currentCandidates = extractCandidates(messageText);
    const historyCandidates = historyText.flatMap(extractCandidates);
    const candidates = currentCandidates.length ? currentCandidates : historyCandidates;
    const durable = DURABLE_PATTERN.test(messageText);
    const timestamp = now();
    const suggestions = [];

    for (const candidate of candidates) {
      const repetitions = historyText.filter(text => extractCandidates(text).some(item => preferenceIdentity(item) === preferenceIdentity(candidate))).length;
      if (!durable && repetitions < 2) continue;
      const identity = preferenceIdentity(candidate);
      if (profile.preferences.some(item => preferenceIdentity(item) === identity)) continue;
      const preference = {
        id: makeId(), ...candidate, status: 'suggested', source: 'conversation',
        confidence: durable ? 0.8 : 0.7,
        evidence: durable ? [messageText] : historyText.filter(text => extractCandidates(text).some(item => preferenceIdentity(item) === identity)).slice(-2),
        createdAt: timestamp, updatedAt: timestamp,
      };
      profile.preferences.push(preference);
      suggestions.push(publicPreference(preference));
    }
    if (suggestions.length) await save(profile);
    return suggestions;
  }
  async function changeStatus(id, status) {
    const profile = await ensureDemoProfile();
    const preference = profile.preferences.find(item => item.id === id);
    if (!preference) throw new Error('偏好不存在');
    preference.status = status;
    preference.updatedAt = now();
    await save(profile);
    return publicPreference(preference);
  }
  async function confirm(id) { return changeStatus(id, 'confirmed'); }
  async function dismiss(id) { return changeStatus(id, 'disabled'); }
  async function upsertManual({ category, key, value, label, evidence = [] }) {
    if (!CATEGORIES.has(category) || !key || value === undefined || !label) throw new Error('手动偏好字段无效');
    const profile = await ensureDemoProfile();
    const candidate = { category, key, value, label };
    const existing = profile.preferences.find(item => preferenceIdentity(item) === preferenceIdentity(candidate));
    const timestamp = now();
    if (existing) {
      Object.assign(existing, { label, status: 'confirmed', source: 'manual', confidence: 1, evidence, updatedAt: timestamp });
      await save(profile);
      return publicPreference(existing);
    }
    const preference = { id: makeId(), ...candidate, status: 'confirmed', source: 'manual', confidence: 1, evidence, createdAt: timestamp, updatedAt: timestamp };
    profile.preferences.push(preference);
    await save(profile);
    return publicPreference(preference);
  }
  async function update(id, changes = {}) {
    const profile = await ensureDemoProfile();
    const preference = profile.preferences.find(item => item.id === id);
    if (!preference) throw new Error('偏好不存在');
    for (const field of ['category', 'key', 'value', 'label', 'confidence', 'evidence']) {
      if (changes[field] !== undefined) preference[field] = changes[field];
    }
    if (!CATEGORIES.has(preference.category) || !preference.key || preference.value === undefined || !preference.label) throw new Error('偏好字段无效');
    preference.updatedAt = now();
    await save(profile);
    return publicPreference(preference);
  }
  async function remove(id) {
    const profile = await ensureDemoProfile();
    const index = profile.preferences.findIndex(item => item.id === id);
    if (index < 0) throw new Error('偏好不存在');
    profile.preferences.splice(index, 1);
    await save(profile);
  }
  async function reset() {
    const timestamp = now();
    const profile = createSeedProfile(timestamp);
    await repository.save(profile);
    return getPublicProfile();
  }

  return { ensureDemoProfile, getPublicProfile, listConfirmed, buildMemoryContext, detectSuggestions, confirm, dismiss, upsertManual, update, delete: remove, reset };
}

module.exports = {
  DEMO_MERCHANT_ID,
  CATEGORIES,
  createInMemoryRepository,
  createMongooseRepository,
  createPreferenceMemory,
};
