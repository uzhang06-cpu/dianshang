/**
 * server.js — 京营智选 · 商家智能选品助手后端（免登录单商家 Demo）
 * 固定一个 Demo 商家身份；会话仍存 MongoDB，刷新后保留；长期画像经商家确认后复用。
 */

const express      = require('express');
const http         = require('http');
const { Server }   = require('socket.io');
const path         = require('path');
const crypto       = require('crypto');
const mongoose     = require('mongoose');

const config          = require('./config');
const { runAgent }    = require('./agent/pipeline');
const knowledge       = require('./knowledge');
const { router: skillsRouter }    = require('./skills');
const { router: toolsRouter }     = require('./tools');
const { router: workflowsRouter } = require('./workflows');
const Session         = require('./models/Session');
const User            = require('./models/User');
const MerchantProfile = require('./models/MerchantProfile');
const {
  DEMO_MERCHANT_ID,
  CATEGORIES,
  createMongooseRepository,
  createPreferenceMemory,
} = require('./services/preference-memory');
const { CAPABILITIES, BOUNDARIES } = require('./config/capabilities');

// 固定的 Demo 商家身份：所有会话、上传和画像都归属它，客户端无法传入任意 userId 绕过。
const DEMO_USER_ID = new mongoose.Types.ObjectId('66c2a0000000000000000001');
const DEMO_USERNAME = 'demo-merchant';
const DEMO_IDENTITY = Object.freeze({
  userId: DEMO_USER_ID,
  merchantId: DEMO_MERCHANT_ID,
  username: DEMO_USERNAME,
});

const preferenceMemory = createPreferenceMemory({
  repository: createMongooseRepository(MerchantProfile),
});

const app    = express();
const server = http.createServer(app);
const io     = new Server(server);

const requiredSecrets = ['DEEPSEEK_API_KEY', 'MONGODB_URI'];
const missingSecrets = requiredSecrets.filter(name => !config[name]);
if (missingSecrets.length) {
  console.error(`[Config] 缺少必要环境变量: ${missingSecrets.join(', ')}`);
  console.error('[Config] 请在本地 .env 或部署平台的环境变量中配置，禁止把密钥写入代码。');
  process.exit(1);
}

require('./db'); // 校验配置后再连接 MongoDB

app.use(express.json());

// 启动时确保固定 Demo 用户、商家画像与长期偏好就绪
async function ensureDemoIdentity() {
  try {
    let user = await User.findOne({ username: DEMO_USERNAME });
    if (!user) {
      user = new User({ username: DEMO_USERNAME, password: crypto.randomBytes(24).toString('hex') });
      await user.save();
      DEMO_IDENTITY.userId = user._id;
      console.log(`[Demo] 已创建固定商家用户 ${DEMO_USERNAME}`);
    }
    await preferenceMemory.ensureDemoProfile();
  } catch (err) {
    console.error('[Demo] 初始化固定身份失败:', err.message);
  }
}

// 统一身份解析：HTTP 与 Socket 都返回固定 Demo 身份，不信任客户端
function resolveIdentity() { return { ...DEMO_IDENTITY }; }
function demoAuth(_req, res, next) {
  _req.user = resolveIdentity();
  next();
}

// ════════════════════════════════════════════════════════════════
//  健康检查
// ════════════════════════════════════════════════════════════════
app.get('/api/health', (req, res) => {
  const keyConfigured = !!(
    config.DEEPSEEK_API_KEY &&
    !config.DEEPSEEK_API_KEY.includes('填写') &&
    config.DEEPSEEK_API_KEY.startsWith('sk-')
  );
  res.json({
    status:           'ok',
    apiKeyConfigured: keyConfigured,
    schoolName:       config.SCHOOL_NAME,
    model:            config.deepseek.model,
    ragEnabled:       config.rag.enabled,
    noLogin:          true,
  });
});

// ════════════════════════════════════════════════════════════════
//  Demo 元信息（无需登录；仅返回模拟数据声明）
// ════════════════════════════════════════════════════════════════
app.get('/api/demo/meta', (req, res) => {
  res.json({
    demo: true,
    product: config.SCHOOL_NAME,
    dataNotice: '本页面经营数据均为答辩演示用模拟数据，不代表真实商家或平台数据',
    merchant: '星海手机数码专营店（Demo）',
    category: '手机通讯',
    asOf: '2026-08-15',
    noLogin: true,
  });
});

// 能力注册表：单一事实源，能力问答直接读取，不走自由生成
app.get('/api/demo/capabilities', (req, res) => {
  res.json({ capabilities: CAPABILITIES, boundaries: BOUNDARIES });
});

// ════════════════════════════════════════════════════════════════
//  会话 API（固定 Demo 身份，不要求登录）
// ════════════════════════════════════════════════════════════════
app.get('/api/sessions', demoAuth, async (req, res) => {
  try {
    const sessions = await Session.find({ userId: req.user.userId })
      .select('id title lastUpdate summary')
      .sort({ lastUpdate: -1 });
    res.json({ sessions: sessions.map(s => s.toJSON()) });
  } catch (err) {
    res.status(500).json({ error: '获取会话列表失败' });
  }
});

app.post('/api/sessions', demoAuth, async (req, res) => {
  try {
    const session = await Session.create({ userId: req.user.userId });
    res.json(session.toJSON());
  } catch (err) {
    res.status(500).json({ error: '创建会话失败' });
  }
});

app.get('/api/sessions/:id', demoAuth, async (req, res) => {
  try {
    const session = await Session.findOne({ _id: req.params.id, userId: req.user.userId });
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json(session.toJSON());
  } catch (err) {
    res.status(404).json({ error: 'Session not found' });
  }
});

app.delete('/api/sessions/:id', demoAuth, async (req, res) => {
  try {
    const result = await Session.deleteOne({ _id: req.params.id, userId: req.user.userId });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Session not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: '删除会话失败' });
  }
});

// ════════════════════════════════════════════════════════════════
//  文件上传 & 解析（固定 Demo 身份）
// ════════════════════════════════════════════════════════════════
const multer = require('multer');
const { parseFile } = require('./services/document-parser');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});

app.post('/api/upload', demoAuth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '未收到文件' });
  try {
    const parsed = await parseFile(req.file);
    res.json({
      ok: true,
      fileName: req.file.originalname,
      fileSize: req.file.size,
      mime: req.file.mimetype,
      ...parsed
    });
  } catch (err) {
    console.error('[upload]', err);
    res.status(500).json({ error: '文件解析失败: ' + err.message });
  }
});

// ── 知识库 / 技能 / 工具 / 工作流 ───────────────────────────────
app.use('/api/knowledge', knowledge.router);
app.use('/api/skills',    skillsRouter);
app.use('/api/tools',     toolsRouter);
app.use('/api/workflows', workflowsRouter);

// ════════════════════════════════════════════════════════════════
//  商家画像与偏好管理 API（固定 Demo 身份，严格字段白名单）
// ════════════════════════════════════════════════════════════════
app.get('/api/demo/profile', async (req, res) => {
  try { res.json(await preferenceMemory.getPublicProfile()); }
  catch (err) { res.status(500).json({ error: '获取商家画像失败' }); }
});

const PREFERENCE_FIELDS = { category: true, key: true, value: true, label: true, evidence: true };

app.post('/api/demo/profile/preferences', async (req, res) => {
  try {
    const candidate = {};
    for (const field of Object.keys(PREFERENCE_FIELDS)) {
      if (req.body[field] !== undefined) candidate[field] = req.body[field];
    }
    const created = await preferenceMemory.upsertManual(candidate);
    res.json(created);
  } catch (err) {
    res.status(400).json({ error: err.message || '偏好字段无效' });
  }
});

app.patch('/api/demo/profile/preferences/:id', async (req, res) => {
  try {
    const changes = {};
    for (const field of Object.keys(PREFERENCE_FIELDS)) {
      if (req.body[field] !== undefined) changes[field] = req.body[field];
    }
    if (typeof req.body.status === 'string' && ['confirmed', 'disabled'].includes(req.body.status)) {
      changes.status = req.body.status;
    }
    const updated = await preferenceMemory.update(req.params.id, changes);
    if (!updated) return res.status(404).json({ error: '偏好不存在' });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message || '偏好更新失败' });
  }
});

app.delete('/api/demo/profile/preferences/:id', async (req, res) => {
  try {
    const removed = await preferenceMemory.delete(req.params.id);
    if (!removed) return res.status(404).json({ error: '偏好不存在' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: '删除偏好失败' });
  }
});

app.post('/api/demo/profile/suggestions/:id/confirm', async (req, res) => {
  try {
    const confirmed = await preferenceMemory.confirm(req.params.id);
    if (!confirmed) return res.status(404).json({ error: '建议不存在或已处理' });
    res.json(confirmed);
  } catch (err) {
    res.status(400).json({ error: err.message || '确认失败' });
  }
});

app.post('/api/demo/profile/suggestions/:id/dismiss', async (req, res) => {
  try {
    const dismissed = await preferenceMemory.dismiss(req.params.id);
    if (!dismissed) return res.status(404).json({ error: '建议不存在或已处理' });
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message || '忽略失败' });
  }
});

app.post('/api/demo/profile/reset', async (req, res) => {
  try { res.json(await preferenceMemory.reset()); }
  catch (err) { res.status(500).json({ error: '重置失败' }); }
});

// ════════════════════════════════════════════════════════════════
//  静态资源
// ════════════════════════════════════════════════════════════════
app.use(express.static(path.join(__dirname)));

// ════════════════════════════════════════════════════════════════
//  Socket.IO — 免登录，固定 Demo 身份
// ════════════════════════════════════════════════════════════════
io.on('connection', (socket) => {
  socket.user = resolveIdentity();
  console.log(`[Socket] 连接: ${socket.id} | 商家: ${socket.user.username}`);

  // ── 收到用户消息 ────────────────────────────────────────────
  socket.on('chat', async ({ message, sessionId, identity: msgIdentity, fileName, fileContent } = {}) => {
    console.log(`[Chat] 商家:${socket.user.username} Session:${sessionId} | ${message?.slice(0, 40)}`);

    let session;
    try {
      if (sessionId && /^[0-9a-fA-F]{24}$/.test(sessionId)) {
        session = await Session.findOne({ _id: sessionId, userId: socket.user.userId });
      }
      if (!session) session = await Session.create({ userId: socket.user.userId });
    } catch (err) {
      console.error('[Chat] 会话加载失败:', err.message);
      socket.emit('response', { success: false, response: '会话加载失败，请重试。' });
      return;
    }

    const history = session.messages.map(m => ({ role: m.role, content: m.content }));

    // 拼接：消息正文 +（可选）已解析的文件内容
    let fullMessage = message || '';
    if (fileName) {
      fullMessage += (fullMessage ? '\n\n' : '') + `[用户上传文件：${fileName}]`;
      if (fileContent) {
        fullMessage += `\n以下是文件内容（已自动解析为文本）：\n"""\n${fileContent}\n"""`;
      }
    }

    // 把已确认长期画像注入上下文，与历史摘要拼接
    let memoryContext = session.summary || '';
    let appliedPreferences = [];
    try {
      const profileContext = await preferenceMemory.buildMemoryContext();
      appliedPreferences = await preferenceMemory.listConfirmed();
      if (profileContext) memoryContext = (memoryContext ? memoryContext + '\n\n' : '') + profileContext;
    } catch (err) {
      console.warn('[Memory] 画像上下文读取失败:', err.message);
    }

    const result = await runAgent({
      socket, message: fullMessage, history, summary: memoryContext, identity: msgIdentity || 'merchant',
    });

    // 异步检测偏好建议（不阻塞回复），并附在 response 上返回前端
    let profileSuggestions = [];
    if (result.success) {
      try {
        profileSuggestions = await preferenceMemory.detectSuggestions({
          message: fullMessage, history,
        });
      } catch (err) {
        console.warn('[Memory] 偏好建议检测失败:', err.message);
      }
    }
    result.profileSuggestions = profileSuggestions;
    // 显式回传本轮真正应用的已确认偏好，让前端/用户看得见画像在参与决策
    result.appliedPreferences = appliedPreferences.map(p => ({ id: p.id, label: p.label, category: p.category }));

    // 立即返回给前端
    socket.emit('response', result);

    if (result.success) {
      session.messages.push({ role: 'user',      content: fullMessage });
      session.messages.push({
        role: 'assistant',
        content: result.response,
        scenario: result.perception?.scenario,
      });

      if ((session.title === '新经营任务' || session.title === '新咨询项目') && session.messages.length >= 2) {
        session.title = (message || '经营任务').slice(0, 15) || '经营任务';
      }

      if (session.messages.length > 20) {
        session.messages = session.messages.slice(-20);
      }

      session.lastUpdate = new Date();
      try { await session.save(); } catch (err) { console.warn('[Chat] 会话保存失败:', err.message); }

      // 异步摘要更新（不阻塞）；这里不长期化画像，画像必须经商家显式确认
      const shouldUpdateSummary = typeof result.updateSummary === 'function';
      if (shouldUpdateSummary) {
        result.updateSummary().then(async (newSummary) => {
          if (newSummary && newSummary !== session.summary) {
            try {
              await Session.findOneAndUpdate({ _id: session._id }, { summary: newSummary });
            } catch (e) {
              console.warn('[Summary] save fail:', e.message);
            }
          }
        }).catch(e => console.warn('[Summary] update fail:', e.message));
      }
    }
  });

  // ── 清空对话：只清会话记忆，不清长期画像 ────────────────────
  socket.on('clear_history', async ({ sessionId } = {}) => {
    try {
      await Session.findOneAndUpdate(
        { _id: sessionId, userId: socket.user.userId },
        { messages: [], summary: '', lastUpdate: new Date() }
      );
      console.log(`[Chat] Session:${sessionId} 历史已清空（长期画像保留）`);
    } catch (err) {
      console.warn('[Chat] 清空失败:', err.message);
    }
  });

  socket.on('disconnect', () => {
    console.log(`[Socket] 断开: ${socket.id}`);
  });
});

// ════════════════════════════════════════════════════════════════
//  启动
// ════════════════════════════════════════════════════════════════
server.listen(config.PORT, async () => {
  const keyOk = config.DEEPSEEK_API_KEY && !config.DEEPSEEK_API_KEY.includes('填写');
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log(`║  京营智选 · 商家智能选品助手（免登录 Demo）       ║`);
  console.log(`║  📡 访问地址: http://localhost:${config.PORT}            ║`);
  console.log(`║  🔑 API Key: ${keyOk ? '✅ 已配置' : '❌ 未配置'}                       ║`);
  console.log(`║  🗄️  MongoDB: ${config.MONGODB_URI ? '✅ 已配置' : '❌ 未配置'}                    ║`);
  console.log('╚══════════════════════════════════════════════════╝\n');
  await ensureDemoIdentity();
});
