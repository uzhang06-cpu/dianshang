const mongoose = require('mongoose');

const preferenceSchema = new mongoose.Schema({
  id: { type: String, required: true },
  category: { type: String, required: true },
  key: { type: String, required: true },
  value: { type: mongoose.Schema.Types.Mixed, required: true },
  label: { type: String, required: true },
  status: { type: String, enum: ['suggested', 'confirmed', 'disabled'], required: true },
  source: { type: String, enum: ['seed', 'conversation', 'manual'], required: true },
  confidence: { type: Number, min: 0, max: 1, required: true },
  evidence: { type: [String], default: [] },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { _id: false });

const merchantProfileSchema = new mongoose.Schema({
  merchantId: { type: String, required: true, unique: true, index: true },
  shopName: { type: String, required: true },
  isDemo: { type: Boolean, default: true },
  preferences: { type: [preferenceSchema], default: [] },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

module.exports = mongoose.models.MerchantProfile || mongoose.model('MerchantProfile', merchantProfileSchema);
