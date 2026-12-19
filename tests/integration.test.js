import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createShirtPng } from './helpers.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'octaview-test-'));
process.env.OCTA_DATA_DIR = path.join(root, 'data');
const { createApplication } = await import('../server/index.js');
const { DashScopeProvider } = await import('../server/provider.js');
const application = await createApplication({ mock: true });
await new Promise((resolve) => application.server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${application.server.address().port}/api`;
let adminCookie = '';

async function request(url, options = {}, cookie = adminCookie) {
  const response = await fetch(`${base}${url}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', cookie, ...options.headers },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json();
  return { response, data };
}

test.after(async () => {
  clearInterval(application.backupTimer);
  await application.scheduler.stop();
  await new Promise((resolve) => application.server.close(resolve));
  application.store.close();
  application.releaseLock();
  await fsp.rm(root, { recursive: true, force: true });
});

test('完整生产、归档、历史去重和子账号隔离流程', async (t) => {
  await t.test('初始化主账号', async () => {
    const status = await request('/auth/status');
    assert.equal(status.data.needsSetup, true);
    const setup = await request('/auth/setup', { method: 'POST', body: { username: 'admin', displayName: '测试管理员', password: 'test-password-123' } });
    assert.equal(setup.response.status, 200);
    assert.equal(setup.data.user.role, 'admin');
    adminCookie = setup.response.headers.get('set-cookie').split(';')[0];
  });

  await t.test('API Key 只读取环境变量且不接受网页保存或清除', async () => {
    const originalKey = process.env.DASHSCOPE_API_KEY;
    const provider = new DashScopeProvider(application.store);
    try {
      delete process.env.DASHSCOPE_API_KEY;
      assert.throws(() => provider.config(), (error) => {
        assert.equal(error.code, 'MissingApiKey');
        return true;
      });
      const missing = await request('/settings');
      assert.equal(missing.data.hasApiKey, false);

      process.env.DASHSCOPE_API_KEY = 'test-only-environment-key';
      assert.equal(provider.config().apiKey, 'test-only-environment-key');
      const configured = await request('/settings');
      assert.equal(configured.data.hasApiKey, true);
      assert.equal(JSON.stringify(configured.data).includes('test-only-environment-key'), false);
      assert.equal(Object.hasOwn(configured.data.settings, 'apiKey'), false);

      const rejected = await request('/settings', { method: 'PUT', body: { apiKey: 'browser-key-must-be-rejected' } });
      assert.equal(rejected.response.status, 400);
      assert.match(rejected.data.error, /环境变量/);
      const removed = await request('/settings/clear-key', { method: 'POST', body: {} });
      assert.equal(removed.response.status, 404);
      assert.equal(fs.existsSync(path.join(process.env.OCTA_DATA_DIR, '.secret')), false);
    } finally {
      if (originalKey === undefined) delete process.env.DASHSCOPE_API_KEY;
      else process.env.DASHSCOPE_API_KEY = originalKey;
    }
  });

  const input = path.join(root, 'input');
  fs.mkdirSync(input);
  const sources = [path.join(input, 'SKU-001.png'), path.join(input, 'SKU-002.png')];
  createShirtPng(sources[0], [70, 95, 125]);
  createShirtPng(sources[1], [135, 85, 72]);
  let createdJobs;

  await t.test('扫描两张原图并自动标记未生成', async () => {
    const scan = await request('/fs/scan', { method: 'POST', body: { path: input } });
    assert.equal(scan.response.status, 200);
    assert.equal(scan.data.files.length, 2);
    assert.ok(scan.data.files.every((file) => file.status === 'pending'));
  });

  await t.test('创建 2×8 任务并全部落盘', async () => {
    const created = await request('/batches', { method: 'POST', body: { items: sources.map((source) => ({ path: source })), config: { model: 'qwen-image-3.0', size: '1024*1024', basePrompt: '保持服装一致，无模特，无拼图' } } });
    assert.equal(created.response.status, 201);
    assert.equal(created.data.jobs.length, 2);
    createdJobs = created.data.jobs;
    const deadline = Date.now() + 20000;
    let jobs = [];
    while (Date.now() < deadline) {
      const result = await request('/jobs?status=history&pageSize=10');
      jobs = result.data.jobs;
      if (jobs.filter((job) => job.status === 'succeeded').length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.deepEqual(jobs.map((job) => job.status).sort(), ['succeeded', 'succeeded']);
    for (const job of jobs) {
      assert.equal(job.succeededTasks, 8);
      assert.equal(job.tasks.length, 8);
      const files = fs.readdirSync(job.outputDir);
      assert.equal(files.filter((file) => file.endsWith('.png')).length, 8);
      assert.equal(fs.existsSync(path.join(job.outputDir, 'manifest.json')), true);
      const image = await fetch(`${base}/media/task/${job.tasks[0].id}`, { headers: { cookie: adminCookie } });
      assert.equal(image.status, 200);
      assert.ok((await image.arrayBuffer()).byteLength > 1000);
    }
  });

  await t.test('再次扫描自动标记完成且重复提交不扣费', async () => {
    const scan = await request('/fs/scan', { method: 'POST', body: { path: input } });
    assert.ok(scan.data.files.every((file) => file.status === 'completed'));
    const duplicate = await request('/batches', { method: 'POST', body: { items: sources.map((source) => ({ path: source })), config: { model: 'qwen-image-3.0', size: '1024*1024', basePrompt: '保持服装一致' } } });
    assert.equal(duplicate.data.batch, null);
    assert.equal(duplicate.data.skipped.length, 2);
    assert.equal(createdJobs.length, 2);
  });

  await t.test('子账号可登录但无法读取主密钥或团队列表', async () => {
    const member = await request('/users', { method: 'POST', body: { username: 'partner', displayName: '同行测试', password: 'partner-password', dailyQuota: 20 } });
    assert.equal(member.response.status, 201);
    const login = await request('/auth/login', { method: 'POST', body: { username: 'partner', password: 'partner-password' } }, '');
    assert.equal(login.response.status, 200);
    const memberCookie = login.response.headers.get('set-cookie').split(';')[0];
    const settings = await request('/settings', {}, memberCookie);
    assert.equal(settings.response.status, 403);
    const users = await request('/users', {}, memberCookie);
    assert.equal(users.response.status, 403);
    const jobs = await request('/jobs', {}, memberCookie);
    assert.equal(jobs.data.total, 0);
    const csv = await fetch(`${base}/export/history.csv`, { headers: { cookie: adminCookie } });
    assert.equal(csv.status, 200);
    const exported = await csv.text();
    assert.equal(exported.trim().split('\r\n').length, 3);
    assert.match(exported, /SKU-001\.png/);
    assert.match(exported, /SKU-002\.png/);
  });

  await t.test('同批重复与并发双击最多提交八次', async () => {
    const duplicateSource = path.join(input, 'SKU-DUP.png');
    createShirtPng(duplicateSource, [82, 120, 96]);
    await request('/fs/scan', { method: 'POST', body: { path: input } });
    const originalSubmit = application.provider.submit;
    const previousSubmitRpm = application.store.getSettings().submitRpm;
    application.store.setSettings({ submitRpm: 120 });
    let submissions = 0;
    application.provider.submit = function (task) {
      if (task.source_path === duplicateSource) submissions += 1;
      return originalSubmit.call(this, task);
    };
    try {
      const payload = { items: [{ path: duplicateSource }, { path: duplicateSource }] };
      const responses = await Promise.all([
        request('/batches', { method: 'POST', body: payload }),
        request('/batches', { method: 'POST', body: payload }),
      ]);
      assert.deepEqual(responses.map((result) => result.response.status).sort(), [200, 201]);
      assert.equal(responses.reduce((total, result) => total + result.data.jobs.length, 0), 1);
      const deadline = Date.now() + 20000;
      let jobs = [];
      while (Date.now() < deadline) {
        const result = await request('/jobs?search=SKU-DUP&pageSize=10');
        jobs = result.data.jobs;
        if (jobs.length === 1 && jobs[0].status === 'succeeded') break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].status, 'succeeded', JSON.stringify({ status: jobs[0].status, submissions, tasks: jobs[0].tasks.map((task) => ({ view: task.viewKey, status: task.status, ready: task.resultReady, error: task.error })) }));
      assert.equal(jobs[0].succeededTasks, 8);
      assert.equal(submissions, 8);
    } finally {
      application.provider.submit = originalSubmit;
      application.store.setSettings({ submitRpm: previousSubmitRpm });
    }
  });

  await t.test('大批量上限明确拒绝且不静默截断', async () => {
    const result = await request('/batches', { method: 'POST', body: { items: Array.from({ length: 5001 }, () => ({ path: sources[0] })) } });
    assert.equal(result.response.status, 400);
    assert.match(result.data.error, /5000/);
  });

  await t.test('完成项跳过后再校验同行额度', async () => {
    const limited = await request('/users', { method: 'POST', body: { username: 'limited', displayName: '一件额度同行', password: 'limited-password', dailyQuota: 1 } });
    assert.equal(limited.response.status, 201);
    const limitedLogin = await request('/auth/login', { method: 'POST', body: { username: 'limited', password: 'limited-password' } }, '');
    const limitedCookie = limitedLogin.response.headers.get('set-cookie').split(';')[0];
    await request('/fs/scan', { method: 'POST', body: { path: input } }, limitedCookie);
    const duplicate = await request('/batches', { method: 'POST', body: { items: sources.map((path) => ({ path })) } }, limitedCookie);
    assert.equal(duplicate.response.status, 200);
    assert.equal(duplicate.data.skipped.length, 2);
    const newSources = [path.join(input, 'SKU-003.png'), path.join(input, 'SKU-004.png')];
    createShirtPng(newSources[0], [92, 110, 72]);
    createShirtPng(newSources[1], [125, 96, 112]);
    await request('/fs/scan', { method: 'POST', body: { path: input } }, limitedCookie);
    const overQuota = await request('/batches', { method: 'POST', body: { items: [...sources, ...newSources].map((path) => ({ path })) } }, limitedCookie);
    assert.equal(overQuota.response.status, 429);
  });

  await t.test('健康检查、同行调度参数和磁盘保护接口生效', async () => {
    const health = await request('/health');
    assert.equal(health.response.status, 200);
    assert.equal(typeof health.data.storage.freeGb, 'number');
    assert.equal(typeof health.data.queue.queued, 'number');
    const backup = await request('/maintenance/backup', { method: 'POST', body: {} });
    assert.equal(backup.response.status, 201);
    assert.equal(fs.existsSync(backup.data.backup.file), true);
    const users = await request('/users');
    const partner = users.data.users.find((user) => user.username === 'partner');
    const updated = await request(`/users/${partner.id}`, { method: 'PATCH', body: { maxConcurrent: 2, priority: 5 } });
    assert.equal(updated.data.user.maxConcurrent, 2);
    assert.equal(updated.data.user.priority, 5);

    const settings = await request('/settings');
    await request('/settings', { method: 'PUT', body: { minFreeGb: 10000 } });
    try {
      const blocked = await request('/batches', { method: 'POST', body: { items: ['SKU-003.png', 'SKU-004.png'].map((name) => ({ path: path.join(input, name) })) } });
      assert.equal(blocked.response.status, 409);
      assert.match(blocked.data.error, /阻止新付费任务/);
    } finally {
      await request('/settings', { method: 'PUT', body: { minFreeGb: settings.data.settings.minFreeGb } });
    }
  });

  await t.test('同一数据目录禁止启动第二个调度服务', async () => {
    await assert.rejects(createApplication({ mock: true }), /已有一个生产服务/);
  });
});
