import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { MODEL_PRESETS } from './views.js';
import { PUBLIC_SETTING_KEYS, DATA_DIR } from './config.js';
import { createDatabaseBackup, listBackups } from './maintenance.js';
import { hashPassword, verifyPassword, createToken, hashToken } from './security.js';
import { publicUser, serializeJob } from './db.js';
import { scanDirectory, listDirectory, validateSource, hashFile, inspectOutput, outputDirectoryFor, isPathInside, mimeFor, IMAGE_EXTENSIONS, diskUsage } from './files.js';

const SESSION_AGE = 30 * 24 * 60 * 60 * 1000;
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseCookies(req) {
  return Object.fromEntries(String(req.headers.cookie || '').split(';').map((item) => item.trim()).filter(Boolean).map((item) => {
    const index = item.indexOf('=');
    return [decodeURIComponent(item.slice(0, index)), decodeURIComponent(item.slice(index + 1))];
  }));
}

function setSession(res, token, req) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `octa_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_AGE / 1000}${secure}`);
}

function cleanText(value, maxLength = 200) {
  return String(value || '').trim().slice(0, maxLength);
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new HttpError(400, '密码需为 8–128 位，建议混合字母、数字与符号');
  }
}

function validateModelConfig(config) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,99}$/.test(config.model)) throw new HttpError(400, '模型 ID 格式不正确');
  const match = /^(\d{3,4})\*(\d{3,4})$/.exec(config.size);
  if (!match) throw new HttpError(400, '输出尺寸格式应为 宽*高，例如 1024*1024');
  const width = Number(match[1]);
  const height = Number(match[2]);
  const area = width * height;
  if (area < 512 * 512 || area > 2048 * 2048 || Math.max(width, height) / Math.min(width, height) > 8) {
    throw new HttpError(400, '输出尺寸超出模型支持范围');
  }
  if (!config.basePrompt || config.basePrompt.length > 12000) throw new HttpError(400, '基础提示词不能为空或超过 12000 字');
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function createApiRouter({ store, scheduler, mockMode, runtime }) {
  const router = express.Router();
  const scanRoots = new Map();

  router.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin) {
      const origin = new URL(req.headers.origin);
      if (origin.host !== req.headers.host) return next(new HttpError(403, '请求来源校验失败'));
    }
    next();
  });

  router.get('/auth/status', (req, res) => {
    res.json({ needsSetup: store.countUsers() === 0 });
  });

  router.post('/auth/setup', asyncRoute(async (req, res) => {
    if (store.countUsers() > 0) throw new HttpError(409, '主账号已初始化，请直接登录');
    const username = cleanText(req.body.username, 40);
    const displayName = cleanText(req.body.displayName, 40) || '主账号';
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new HttpError(400, '账号需为 3–40 位字母、数字或 _ . -');
    validatePassword(req.body.password);
    const user = store.createUser({ username, displayName, passwordHash: hashPassword(req.body.password), role: 'admin', dailyQuota: 100000 });
    const token = createToken();
    store.createSession(user.id, hashToken(token), SESSION_AGE);
    setSession(res, token, req);
    res.json({ user: publicUser(user) });
  }));

  router.post('/auth/login', asyncRoute(async (req, res) => {
    const user = store.getUserByUsername(cleanText(req.body.username, 40));
    if (!user || !user.active || !verifyPassword(String(req.body.password || ''), user.password_hash)) throw new HttpError(401, '账号或密码错误，或账号已停用');
    const token = createToken();
    store.createSession(user.id, hashToken(token), SESSION_AGE);
    setSession(res, token, req);
    res.json({ user: publicUser(user) });
  }));

  router.use((req, res, next) => {
    const token = parseCookies(req).octa_session;
    const tokenHash = token ? hashToken(token) : '';
    const user = tokenHash ? store.getSessionUser(tokenHash) : null;
    if (!user) return next(new HttpError(401, '登录已失效，请重新登录'));
    req.user = user;
    req.tokenHash = tokenHash;
    next();
  });

  router.post('/auth/logout', (req, res) => {
    store.deleteSession(req.tokenHash);
    res.setHeader('Set-Cookie', 'octa_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    res.json({ ok: true });
  });

  router.get('/auth/me', (req, res) => {
    res.json({ user: publicUser(req.user), dailyCreated: store.dailyCreated(req.user.id) });
  });

  router.get('/config', (req, res) => {
    const settings = store.getSettings();
    res.json({
      models: MODEL_PRESETS,
      model: settings.model,
      size: settings.size,
      basePrompt: settings.basePrompt,
      negativePrompt: settings.negativePrompt,
      promptExtend: settings.promptExtend,
      enableThinking: settings.enableThinking,
      watermark: settings.watermark,
      queuePaused: settings.queuePaused,
      submitRpm: settings.submitRpm,
      maxInflight: settings.maxInflight,
      mockMode,
    });
  });

  router.get('/dashboard', (req, res) => {
    res.json({ stats: store.dashboardStats(req.user), dailyCreated: store.dailyCreated(req.user.id) });
  });

  router.get('/health', asyncRoute(async (req, res) => {
    const settings = store.getSettings();
    const disk = await diskUsage();
    const queue = store.db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
        SUM(CASE WHEN status IN ('submitting', 'submitted', 'running', 'polling', 'downloading') THEN 1 ELSE 0 END) AS inflight,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        MIN(CASE WHEN status = 'queued' THEN created_at END) AS oldest_queued_at
      FROM tasks
    `).get();
    const storageOk = disk.freeGb >= Number(settings.minFreeGb);
    res.json({
      ok: storageOk,
      storage: { ...disk, minimumFreeGb: Number(settings.minFreeGb), ok: storageOk },
      queue: {
        queued: queue.queued || 0,
        inflight: queue.inflight || 0,
        failed: queue.failed || 0,
        oldestQueuedSeconds: queue.oldest_queued_at ? Math.max(0, Math.round((Date.now() - queue.oldest_queued_at) / 1000)) : 0,
      },
      scheduler: { storageOk: scheduler.storage.ok, checkedAt: scheduler.storage.checkedAt },
      checkedAt: Date.now(),
    });
  }));

  const adminOnly = (req, res, next) => req.user.role === 'admin' ? next() : next(new HttpError(403, '仅主账号可执行此操作'));

  router.get('/settings', adminOnly, (req, res) => {
    const all = store.getSettings();
    const settings = Object.fromEntries(PUBLIC_SETTING_KEYS.map((key) => [key, all[key]]));
    res.json({
      settings,
      hasApiKey: Boolean(String(process.env.DASHSCOPE_API_KEY || '').trim()),
      mockMode,
      backups: listBackups(DATA_DIR),
      backupError: runtime.backupError,
    });
  });

  router.put('/settings', adminOnly, (req, res) => {
    if (Object.hasOwn(req.body, 'apiKey')) throw new HttpError(400, 'API Key 仅允许通过 DASHSCOPE_API_KEY 环境变量配置');
    const current = store.getSettings();
    const values = {};
    for (const key of PUBLIC_SETTING_KEYS) {
      if (Object.hasOwn(req.body, key)) values[key] = req.body[key];
    }
    const merged = { ...current, ...values };
    validateModelConfig(merged);
    const url = new URL(merged.baseUrl);
    if (!['https:', 'http:'].includes(url.protocol)) throw new HttpError(400, 'API 地址仅支持 HTTP/HTTPS');
    const rules = {
      submitRpm: [1, 10000], maxInflight: [1, 200], pollRps: [1, 20],
      pollIntervalMs: [1000, 60000], maxRetries: [1, 10],
      remoteTimeoutMinutes: [5, 1440], minFreeGb: [1, 10000],
    };
    for (const [key, [min, max]] of Object.entries(rules)) {
      const value = Number(merged[key]);
      if (!Number.isInteger(value) || value < min || value > max) throw new HttpError(400, `${key} 需在 ${min}–${max} 之间`);
      values[key] = value;
    }
    for (const key of ['queuePaused', 'promptExtend', 'enableThinking', 'watermark']) values[key] = Boolean(merged[key]);
    values.baseUrl = merged.baseUrl.replace(/\/$/, '');
    store.setSettings(values);
    res.json({ ok: true, message: '配置已保存；真实出图需用一张样图验收' });
  });

  router.post('/maintenance/backup', adminOnly, asyncRoute(async (req, res) => {
    if (runtime.backupBusy) throw new HttpError(409, '另一个数据库备份正在执行，请稍后重试');
    runtime.backupBusy = true;
    const operation = createDatabaseBackup(store, DATA_DIR);
    runtime.backupPromise = operation;
    try {
      const backup = await operation;
      runtime.backupError = '';
      res.status(201).json({ backup, message: '备份已创建并通过完整性校验' });
    } catch (error) {
      runtime.backupError = error.message;
      throw error;
    } finally {
      runtime.backupBusy = false;
      if (runtime.backupPromise === operation) runtime.backupPromise = null;
    }
  }));

  router.post('/queue/toggle', adminOnly, (req, res) => {
    const queuePaused = !store.getSettings().queuePaused;
    store.setSettings({ queuePaused });
    res.json({ queuePaused });
  });

  router.get('/users', adminOnly, (req, res) => {
    res.json({ users: store.listUsers().map(publicUser) });
  });

  router.post('/users', adminOnly, asyncRoute(async (req, res) => {
    const username = cleanText(req.body.username, 40);
    const displayName = cleanText(req.body.displayName, 40);
    const dailyQuota = Number(req.body.dailyQuota || 500);
    const maxConcurrent = Number(req.body.maxConcurrent || 10);
    const priority = Number(req.body.priority || 3);
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new HttpError(400, '账号需为 3–40 位字母、数字或 _ . -');
    if (!displayName) throw new HttpError(400, '请填写同行名称');
    if (!Number.isInteger(dailyQuota) || dailyQuota < 1 || dailyQuota > 100000) throw new HttpError(400, '每日原图额度需在 1–100000 之间');
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 200) throw new HttpError(400, '单账号最大在途需在 1–200 之间');
    if (!Number.isInteger(priority) || priority < 1 || priority > 5) throw new HttpError(400, '调度优先级需在 1–5 之间');
    validatePassword(req.body.password);
    if (store.getUserByUsername(username)) throw new HttpError(409, '该登录账号已存在');
    const user = store.createUser({ username, displayName, passwordHash: hashPassword(req.body.password), dailyQuota, maxConcurrent, priority });
    res.status(201).json({ user: publicUser(user) });
  }));

  router.patch('/users/:id', adminOnly, (req, res) => {
    const user = store.getUserById(req.params.id);
    if (!user) throw new HttpError(404, '账号不存在');
    const values = {};
    if (Object.hasOwn(req.body, 'active')) {
      if (user.id === req.user.id && !req.body.active) throw new HttpError(400, '不能停用当前主账号');
      values.active = req.body.active ? 1 : 0;
    }
    const rules = { dailyQuota: [1, 100000], maxConcurrent: [1, 200], priority: [1, 5] };
    for (const [key, [min, max]] of Object.entries(rules)) {
      if (!Object.hasOwn(req.body, key)) continue;
      const value = Number(req.body[key]);
      if (!Number.isInteger(value) || value < min || value > max) throw new HttpError(400, `${key} 需在 ${min}–${max} 之间`);
      values[key] = value;
    }
    if (Object.hasOwn(req.body, 'displayName')) values.displayName = cleanText(req.body.displayName, 40) || user.display_name;
    if (req.body.password) {
      validatePassword(req.body.password);
      values.passwordHash = hashPassword(req.body.password);
    }
    const updated = store.updateUser(user.id, values);
    if (values.active === 0 || values.passwordHash) store.deleteUserSessions(user.id);
    res.json({ user: publicUser(updated) });
  });

  function registerRoot(userId, root) {
    if (!scanRoots.has(userId)) scanRoots.set(userId, new Set());
    scanRoots.get(userId).add(path.resolve(root));
  }

  function assertRegistered(userId, filePath) {
    const roots = scanRoots.get(userId) || new Set();
    if (![...roots].some((root) => isPathInside(root, filePath))) throw new HttpError(403, '请先扫描此图片所在文件夹');
  }

  router.post('/fs/list', asyncRoute(async (req, res) => {
    res.json(await listDirectory(cleanText(req.body.path, 1000)));
  }));

  router.post('/fs/scan', asyncRoute(async (req, res) => {
    const root = cleanText(req.body.path, 1000);
    if (!root) throw new HttpError(400, '请选择图片文件夹');
    const result = await scanDirectory(root, Boolean(req.body.recursive), store);
    registerRoot(req.user.id, result.root);
    res.json(result);
  }));

  router.post('/batches', asyncRoute(async (req, res) => {
    const selected = Array.isArray(req.body.items) ? req.body.items : [];
    if (!selected.length) throw new HttpError(400, '请至少选择一张原图');
    if (selected.length > 5000) throw new HttpError(400, '单个批次最多 5000 件原图');
    const settings = store.getSettings();
    const config = {
      model: cleanText(req.body.config?.model || settings.model, 100),
      size: cleanText(req.body.config?.size || settings.size, 20),
      basePrompt: String(req.body.config?.basePrompt || settings.basePrompt).trim(),
      negativePrompt: String(settings.negativePrompt || ''),
      promptExtend: settings.promptExtend,
      enableThinking: settings.enableThinking,
      watermark: settings.watermark,
    };
    validateModelConfig(config);
    const items = [];
    const skipped = [];
    await mapLimit(selected, 8, async (source) => {
      const sourcePath = cleanText(source.path || source, 2000);
      assertRegistered(req.user.id, sourcePath);
      const { absolute, stat } = await validateSource(sourcePath);
      const output = inspectOutput(absolute);
      if (output.complete) {
        skipped.push({ path: absolute, reason: '本地 8 张结果已齐全' });
        return;
      }
      const sourceHash = await hashFile(absolute);
      const history = store.findSuccessfulSource(absolute, sourceHash);
      if (req.body.skipCompleted !== false && history && !output.partial) {
        skipped.push({ path: absolute, reason: `已于 ${new Date(history.completed_at).toLocaleString('zh-CN')} 生成` });
        return;
      }
      items.push({
        sourcePath: absolute,
        sourceName: path.basename(absolute),
        sourceHash,
        sourceSize: stat.size,
        outputDir: outputDirectoryFor(absolute),
        existingViews: output.existingViews,
      });
    });
    if (!items.length) return res.json({ batch: null, jobs: [], skipped });
    const minimumFreeGb = Number(settings.minFreeGb);
    const outputRoots = [...new Set(items.map((item) => path.parse(item.outputDir).root))];
    const disks = await Promise.all([...outputRoots.map((root) => diskUsage(root)), diskUsage()]);
    if (Math.min(...disks.map((disk) => disk.freeGb)) < minimumFreeGb) {
      throw new HttpError(409, `磁盘可用空间低于 ${minimumFreeGb}GB，已阻止新付费任务；请释放空间后重试`);
    }
    const folderName = path.basename(path.dirname(items[0].sourcePath)) || '服装批次';
    const result = store.createBatch({
      userId: req.user.id,
      name: `${folderName} · ${new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`,
      items,
      config,
    });
    scheduler.tick();
    res.status(result.jobs.length ? 201 : 200).json({ ...result, skipped: [...skipped, ...result.skipped] });
  }));

  router.get('/batches', (req, res) => {
    res.json({ batches: store.listBatches(req.user) });
  });

  router.get('/jobs', (req, res) => {
    const result = store.listJobs(req.user, {
      status: cleanText(req.query.status, 20),
      search: cleanText(req.query.search, 200),
      batchId: cleanText(req.query.batchId, 60),
      userId: cleanText(req.query.userId, 60),
      page: Math.max(1, Number(req.query.page) || 1),
      pageSize: Math.min(100, Math.max(1, Number(req.query.pageSize) || 30)),
    });
    const jobs = result.rows.map((job) => serializeJob(job, store.getJobTasks(job.id)));
    res.json({ ...result, jobs });
  });

  router.get('/jobs/:id', (req, res) => {
    const job = store.getJobForUser(req.params.id, req.user);
    if (!job) throw new HttpError(404, '任务不存在');
    res.json({ job: serializeJob(job, store.getJobTasks(job.id)) });
  });

  router.post('/jobs/:id/retry', (req, res) => {
    const job = store.getJobForUser(req.params.id, req.user);
    if (!job) throw new HttpError(404, '任务不存在');
    if (job.status === 'succeeded') throw new HttpError(400, '该任务的 8 张结果已齐全');
    store.retryJob(job.id);
    scheduler.tick();
    res.json({ ok: true });
  });

  router.get('/media/local', (req, res) => {
    const filePath = cleanText(req.query.path, 2000);
    assertRegistered(req.user.id, filePath);
    if (!IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) || !fs.existsSync(filePath)) throw new HttpError(404, '图片不存在');
    res.setHeader('Content-Type', mimeFor(filePath));
    res.setHeader('Cache-Control', 'private, max-age=60');
    fs.createReadStream(filePath).pipe(res);
  });

  router.get('/media/source/:jobId', (req, res) => {
    const job = store.getJobForUser(req.params.jobId, req.user);
    if (!job || !fs.existsSync(job.source_path)) throw new HttpError(404, '原图不存在');
    res.setHeader('Content-Type', mimeFor(job.source_path));
    fs.createReadStream(job.source_path).pipe(res);
  });

  router.get('/media/task/:taskId', (req, res) => {
    const task = store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.taskId);
    if (!task) throw new HttpError(404, '结果不存在');
    const job = store.getJobForUser(task.job_id, req.user);
    if (!job) throw new HttpError(404, '结果不存在');
    const filePath = task.output_path && fs.existsSync(task.output_path) ? task.output_path : task.temp_path;
    if (!filePath || !fs.existsSync(filePath)) throw new HttpError(404, '图片尚未生成');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    fs.createReadStream(filePath).pipe(res);
  });

  router.get('/export/history.csv', (req, res) => {
    const result = store.listJobs(req.user, {
      status: 'history',
      search: cleanText(req.query.search, 200),
      batchId: cleanText(req.query.batchId, 60),
      userId: cleanText(req.query.userId, 60),
      paginate: false,
    });
    const safe = (value) => {
      let text = String(value ?? '');
      if (/^[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replaceAll('"', '""')}"`;
    };
    const lines = ['原图,账号,模型,状态,完成视角,输出目录,创建时间,完成时间'];
    for (const job of result.rows) {
      const tasks = store.getJobTasks(job.id);
      lines.push([job.source_name, job.display_name, job.model, job.status, `${job.succeeded_tasks}/8`, job.output_dir,
        new Date(job.created_at).toLocaleString('zh-CN'), job.completed_at ? new Date(job.completed_at).toLocaleString('zh-CN') : ''].map(safe).join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="octaview-history.csv"');
    res.send(`\uFEFF${lines.join('\r\n')}`);
  });

  return router;
}

export function apiErrorHandler(error, req, res, next) {
  void next;
  const status = error.status || (error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 500);
  if (status >= 500) console.error(error);
  res.status(status).json({ error: status >= 500 ? '服务端处理失败，请查看运行日志' : error.message });
}
