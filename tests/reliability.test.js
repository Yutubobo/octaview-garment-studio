import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createShirtPng, createInterlacedPng, pngChunk } from './helpers.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'octaview-reliability-'));
process.env.OCTA_DATA_DIR = path.join(root, 'data');
const { Store } = await import('../server/db.js');
const { Scheduler } = await import('../server/scheduler.js');
const { saveTaskImage, inspectOutput, isValidResultFile, validateResultImage, finalizeJobFiles } = await import('../server/files.js');
const { VIEWS } = await import('../server/views.js');

test.after(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

function harness(name) {
  const dataDir = path.join(root, name);
  const store = new Store(dataDir);
  const admin = store.createUser({ username: 'admin', displayName: '主账号', passwordHash: 'unused', role: 'admin', dailyQuota: 100000 });
  return { store, admin, dataDir };
}

function createJob(store, userId, name, outputDir, existingViews = []) {
  const sourcePath = path.join(root, `${name}.png`);
  createShirtPng(sourcePath);
  const stat = fs.statSync(sourcePath);
  const destination = outputDir || path.join(root, `${name}_8views`);
  if (existingViews.length) fs.mkdirSync(destination, { recursive: true });
  for (const view of VIEWS.filter((entry) => existingViews.includes(entry.key))) {
    fs.copyFileSync(sourcePath, path.join(destination, view.filename));
  }
  return store.createBatch({
    userId,
    name,
    items: [{ sourcePath, sourceName: `${name}.png`, sourceHash: name, sourceSize: stat.size, outputDir: destination, existingViews }],
    config: store.getSettings(),
  }).jobs[0];
}

test('同优先级同行轮流调度，单账号在途上限独立生效', async (t) => {
  const { store, admin } = harness('fairness');
  t.after(() => store.close());
  const member = store.createUser({ username: 'member', displayName: '同行', passwordHash: 'unused' });
  createJob(store, admin.id, 'admin-job');
  createJob(store, member.id, 'member-job');
  const sequence = [];
  for (let index = 0; index < 6; index += 1) {
    const task = store.nextQueuedTask();
    assert.ok(task);
    assert.equal(store.claimForSubmit(task.id), true);
    sequence.push(task.user_id);
  }
  assert.deepEqual(sequence, [admin.id, member.id, admin.id, member.id, admin.id, member.id]);

  store.updateUser(admin.id, { maxConcurrent: 1 });
  const memberTask = store.nextQueuedTask();
  assert.equal(memberTask.user_id, member.id);
  assert.equal(store.claimForSubmit(memberTask.id), true);
  store.updateUser(member.id, { maxConcurrent: 1 });
  assert.equal(store.nextQueuedTask(), undefined);
});

test('同批重复与后续重复请求都事务性去重，只保留八个任务', async (t) => {
  const { store, admin } = harness('duplicate-protection');
  t.after(() => store.close());
  const sourcePath = path.join(root, 'duplicate-protection.png');
  createShirtPng(sourcePath);
  const item = {
    sourcePath,
    sourceName: 'duplicate-protection.png',
    sourceHash: 'duplicate-source-hash',
    sourceSize: fs.statSync(sourcePath).size,
    outputDir: path.join(root, 'duplicate-protection_8views'),
    existingViews: [],
  };
  const first = store.createBatch({ userId: admin.id, name: 'duplicate', items: [item, item], config: store.getSettings() });
  assert.equal(first.jobs.length, 1);
  assert.equal(first.skipped.length, 1);
  const second = store.createBatch({ userId: admin.id, name: 'double-click', items: [item], config: store.getSettings() });
  assert.equal(second.batch, null);
  assert.equal(second.jobs.length, 0);
  assert.equal(second.skipped.length, 1);
  assert.match(second.skipped[0].reason, /未重复创建付费任务/);
  assert.equal(store.getJobTasks(first.jobs[0].id).length, 8);
  assert.equal(store.listJobs(admin, { paginate: false }).total, 1);
});

test('新账号从当前调度时钟开始，不追平历史而垄断队列', async (t) => {
  const { store, admin } = harness('new-user-clock');
  t.after(() => store.close());
  store.updateUser(admin.id, { priority: 5, maxConcurrent: 200 });
  for (let index = 0; index < 4; index += 1) createJob(store, admin.id, `clock-admin-job-${index}`);
  for (let index = 0; index < 20; index += 1) {
    const task = store.nextQueuedTask();
    assert.equal(store.claimForSubmit(task.id), true);
  }
  const adminClock = store.getUserById(admin.id).last_scheduled_at;
  assert.ok(adminClock > 0);
  const member = store.createUser({ username: 'clock-member', displayName: '新同行', passwordHash: 'unused', priority: 1, maxConcurrent: 200 });
  assert.equal(member.last_scheduled_at, adminClock);
  createJob(store, member.id, 'clock-member-job');
  const first = store.nextQueuedTask();
  store.claimForSubmit(first.id);
  const second = store.nextQueuedTask();
  assert.equal(first.user_id, admin.id);
  assert.equal(second.user_id, member.id);
});

test('提交中断转人工复核，云端超时不会自动重复提交', async (t) => {
  const { store, admin } = harness('recovery');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'recovery-job');
  const queued = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(queued.id), true);
  const recovered = store.recover();
  assert.equal(recovered.uncertainSubmissions, 1);
  const uncertain = store.getJobTasks(job.id).find((task) => task.id === queued.id);
  assert.equal(uncertain.status, 'failed');
  assert.match(uncertain.error, /避免重复计费/);
  assert.equal(store.getJob(job.id).status, 'failed');

  const remote = store.getJobTasks(job.id).find((task) => task.status === 'queued');
  store.markSubmitted(remote.id, 'remote-task-1', 'request-1');
  store.db.prepare('UPDATE tasks SET submitted_at = ? WHERE id = ?').run(Date.now() - 7200000, remote.id);
  assert.equal(store.expireRemoteTasks(3600000), 1);
  const expired = store.getJobTasks(job.id).find((task) => task.id === remote.id);
  assert.equal(expired.status, 'failed');
  assert.equal(expired.remote_task_id, 'remote-task-1');
  assert.equal(expired.retries, 0);
  assert.match(expired.error, /人工复核/);

  store.markResultReady(remote.id, 'request-ready');
  store.retryJob(job.id);
  assert.equal(store.expireRemoteTasks(3600000), 0);
  const restored = store.getJobTasks(job.id).find((task) => task.id === remote.id);
  assert.equal(restored.status, 'submitted');
  assert.equal(restored.remote_task_id, 'remote-task-1');
  assert.equal(restored.result_ready, 1);
  assert.equal(restored.retries, 0);
});

test('归档失败保留八张结果，恢复后不重新调用模型', async (t) => {
  const { store, admin } = harness('archive');
  t.after(() => store.close());
  const blockedOutput = path.join(root, 'blocked-output');
  fs.writeFileSync(blockedOutput, 'not a directory');
  const job = createJob(store, admin.id, 'archive-job', blockedOutput);
  const image = fs.readFileSync(job.source_path);
  for (const task of store.getJobTasks(job.id)) {
    const paths = await saveTaskImage(job, task, image);
    store.completeTask(task.id, paths.tempPath, paths.outputPath, 'request-archive');
  }
  let submissions = 0;
  let polls = 0;
  const provider = {
    async submit() { submissions += 1; throw new Error('不应提交'); },
    async poll() { polls += 1; throw new Error('不应轮询'); },
  };
  const scheduler = new Scheduler(store, provider);
  scheduler.tick();
  await scheduler.stop();
  assert.equal(store.getJob(job.id).status, 'failed');
  assert.match(store.getJob(job.id).error, /归档失败/);
  assert.ok(store.getJobTasks(job.id).every((task) => task.status === 'succeeded'));

  fs.rmSync(blockedOutput);
  store.retryJob(job.id);
  const recoveredScheduler = new Scheduler(store, provider);
  recoveredScheduler.tick();
  await recoveredScheduler.stop();
  assert.equal(store.getJob(job.id).status, 'succeeded');
  assert.equal(fs.readdirSync(blockedOutput).filter((file) => file.endsWith('.png')).length, 8);
  assert.equal(fs.existsSync(path.join(blockedOutput, 'manifest.json')), true);
  assert.equal(submissions, 0);
  assert.equal(polls, 0);
});

test('损坏图片不会被视为完成，也不会原子写入结果暂存区', async (t) => {
  const { store, admin } = harness('integrity');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'integrity-job');
  const task = store.getJobTasks(job.id)[0];
  await assert.rejects(saveTaskImage(job, task, Buffer.from('not an image')), /完整 PNG/);
  assert.equal(fs.existsSync(path.join(process.env.OCTA_DATA_DIR, 'staging', job.id, '01_正面.png')), false);

  const outputDir = inspectOutput(job.source_path).outputDir;
  fs.mkdirSync(outputDir, { recursive: true });
  const outputFile = path.join(outputDir, '01_正面.png');
  fs.writeFileSync(outputFile, 'truncated');
  assert.equal(isValidResultFile(outputFile), false);
  assert.equal(inspectOutput(job.source_path).complete, false);
  assert.equal(inspectOutput(job.source_path).existingViews.length, 0);
});

test('云端成功后磁盘受阻只保留结果，恢复下载不重新提交', async (t) => {
  const { store, admin } = harness('ready-disk-blocked');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'ready-disk-job');
  const queued = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(queued.id), true);
  store.markSubmitted(queued.id, 'ready-remote-task', 'ready-request');
  let submissions = 0;
  let downloads = 0;
  const scheduler = new Scheduler(store, {
    async submit() { submissions += 1; throw new Error('不应重复提交'); },
    async poll() { return { status: 'SUCCEEDED', url: 'https://example.invalid/result.png', requestId: 'ready-request' }; },
    async download() { downloads += 1; return fs.readFileSync(job.source_path); },
  });
  scheduler.storage = { ok: false, freeGb: 0 };
  await scheduler.pollTask(store.getJobTasks(job.id).find((task) => task.id === queued.id), store.getSettings());
  const blocked = store.getJobTasks(job.id).find((task) => task.id === queued.id);
  assert.equal(blocked.status, 'submitted');
  assert.equal(blocked.result_ready, 1);
  assert.equal(blocked.remote_task_id, 'ready-remote-task');
  assert.equal(downloads, 0);
  store.db.prepare('UPDATE tasks SET submitted_at = ? WHERE id = ?').run(Date.now() - 7200000, queued.id);
  assert.equal(store.expireRemoteTasks(3600000), 0);

  scheduler.storage = { ok: true, freeGb: 100 };
  await scheduler.pollTask(store.getJobTasks(job.id).find((task) => task.id === queued.id), store.getSettings());
  await scheduler.stop();
  const recovered = store.getJobTasks(job.id).find((task) => task.id === queued.id);
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.remote_task_id, 'ready-remote-task');
  assert.equal(downloads, 1);
  assert.equal(submissions, 0);
});

test('结果下载 404 转人工复核，重试刷新地址但不重新提交', async (t) => {
  const { store, admin } = harness('permanent-download-error');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'permanent-download-job');
  const queued = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(queued.id), true);
  store.markSubmitted(queued.id, 'permanent-remote-task', 'permanent-request');
  let submissions = 0;
  let polls = 0;
  let available = false;
  const scheduler = new Scheduler(store, {
    async submit() { submissions += 1; throw new Error('不应重复提交'); },
    async poll() { polls += 1; return { status: 'SUCCEEDED', url: available ? 'mock://renewed' : 'mock://expired', requestId: 'permanent-request' }; },
    async download() {
      if (available) return fs.readFileSync(job.source_path);
      const error = new Error('下载结果失败 (404)');
      error.retryable = false;
      throw error;
    },
  });
  scheduler.storage = { ok: true, freeGb: 100 };
  await scheduler.pollTask(store.getJobTasks(job.id).find((task) => task.id === queued.id), store.getSettings());
  const failed = store.getJobTasks(job.id).find((task) => task.id === queued.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result_ready, 1);
  assert.equal(failed.remote_task_id, 'permanent-remote-task');
  assert.equal(failed.download_attempts, 1);
  assert.match(failed.error, /不重新提交生成/);
  assert.equal(store.expireRemoteTasks(1), 0);

  available = true;
  store.retryJob(job.id);
  const retry = store.getJobTasks(job.id).find((task) => task.id === queued.id);
  assert.equal(retry.status, 'submitted');
  assert.equal(retry.result_url, null);
  await scheduler.pollTask(retry, store.getSettings());
  await scheduler.stop();
  const recovered = store.getJobTasks(job.id).find((task) => task.id === queued.id);
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.remote_task_id, 'permanent-remote-task');
  assert.equal(polls, 2);
  assert.equal(submissions, 0);
});

test('结果就绪后的磁盘检查窗口不会重复认领和下载', async (t) => {
  const { store, admin } = harness('result-claim-race');
  t.after(() => store.close());
  store.setSettings({ queuePaused: true });
  const job = createJob(store, admin.id, 'result-claim-race-job');
  const queued = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(queued.id), true);
  store.markSubmitted(queued.id, 'claim-race-remote', 'claim-race-request');
  let polls = 0;
  let downloads = 0;
  const scheduler = new Scheduler(store, {
    async poll() { polls += 1; return { status: 'SUCCEEDED', url: 'mock://claim-race', requestId: 'claim-race-request' }; },
    async download() { downloads += 1; return fs.readFileSync(job.source_path); },
  });
  scheduler.storage = { ok: true, freeGb: 100 };
  const statfs = fsp.statfs;
  let releaseDisk;
  let markEntered;
  const gate = new Promise((resolve) => { releaseDisk = resolve; });
  const entered = new Promise((resolve) => { markEntered = resolve; });
  let signaled = false;
  fsp.statfs = async (target) => {
    if (!signaled) { signaled = true; markEntered(); }
    await gate;
    return statfs(target);
  };
  try {
    const firstPoll = scheduler.pollTask(store.getJobTasks(job.id).find((task) => task.id === queued.id), store.getSettings());
    await entered;
    scheduler.tick();
    releaseDisk();
    await firstPoll;
  } finally {
    releaseDisk();
    fsp.statfs = statfs;
    await scheduler.stop();
  }
  assert.equal(polls, 1);
  assert.equal(downloads, 1);
  assert.equal(store.getJobTasks(job.id).find((task) => task.id === queued.id).status, 'succeeded');
});

test('跨盘归档清理残件并替换旧输出，最终文件和 manifest 完整', async (t) => {
  const { store, admin } = harness('cross-device-archive');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'cross-device-job');
  let tasks = store.getJobTasks(job.id);
  for (const task of tasks) {
    const paths = await saveTaskImage(job, task, fs.readFileSync(job.source_path));
    store.completeTask(task.id, paths.tempPath, paths.outputPath, `archive-${task.view_key}`);
  }
  tasks = store.getJobTasks(job.id);
  fs.mkdirSync(job.output_dir, { recursive: true });
  fs.writeFileSync(tasks[0].output_path, 'stale output');
  const partialOutput = path.join(job.output_dir, `.${path.basename(tasks[0].output_path)}.${job.id}.part`);
  fs.writeFileSync(partialOutput, 'stale partial');
  const rename = fsp.rename;
  fsp.rename = async (source, destination) => {
    if (source === tasks[0].temp_path && destination === tasks[0].output_path) {
      const error = new Error('simulated cross-device rename');
      error.code = 'EXDEV';
      throw error;
    }
    return rename(source, destination);
  };
  try {
    await finalizeJobFiles(job, store.getJobTasks(job.id));
  } finally {
    fsp.rename = rename;
  }
  assert.ok(tasks.every((task) => isValidResultFile(task.output_path)));
  assert.equal(fs.readdirSync(job.output_dir).some((file) => file.endsWith('.part')), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(job.output_dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.views.length, 8);
  assert.equal(manifest.views[0].requestId, `archive-${manifest.views[0].view}`);
});

test('5:1 优先级按比例调度，低优先级不会长期饥饿', async (t) => {
  const { store, admin } = harness('weighted-fairness');
  t.after(() => store.close());
  const member = store.createUser({ username: 'weighted-member', displayName: '低优先级同行', passwordHash: 'unused' });
  store.updateUser(admin.id, { priority: 5, maxConcurrent: 200 });
  store.updateUser(member.id, { priority: 1, maxConcurrent: 200 });
  for (let index = 0; index < 10; index += 1) {
    createJob(store, admin.id, `weighted-admin-${index}`);
    createJob(store, member.id, `weighted-member-${index}`);
  }
  const sequence = [];
  for (let index = 0; index < 60; index += 1) {
    const task = store.nextQueuedTask();
    assert.ok(task);
    assert.equal(store.claimForSubmit(task.id), true);
    sequence.push(task.user_id);
  }
  assert.equal(sequence.filter((userId) => userId === admin.id).length, 50);
  assert.equal(sequence.filter((userId) => userId === member.id).length, 10);
  const memberPositions = sequence.map((userId, index) => userId === member.id ? index : -1).filter((index) => index >= 0);
  assert.ok(Math.max(...memberPositions.slice(1).map((position, index) => position - memberPositions[index])) <= 6, JSON.stringify(memberPositions));
});

test('部分旧图只补缺失视角，manifest 不伪造旧图请求编号', async (t) => {
  const { store, admin } = harness('partial-existing');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'partial-existing-job', undefined, ['front', 'back']);
  const tasks = store.getJobTasks(job.id);
  assert.equal(tasks.length, 8);
  assert.equal(tasks.filter((task) => task.status === 'succeeded').length, 2);
  assert.equal(tasks.filter((task) => task.status === 'queued').length, 6);
  const oldHashes = new Map(tasks.filter((task) => task.status === 'succeeded').map((task) => [task.view_key, fs.readFileSync(task.output_path).toString('base64')]));
  for (const task of tasks.filter((entry) => entry.status === 'queued')) {
    const paths = await saveTaskImage(job, task, fs.readFileSync(job.source_path));
    store.completeTask(task.id, paths.tempPath, paths.outputPath, `request-${task.view_key}`);
  }
  fs.rmSync(tasks.find((task) => task.view_key === 'front').output_path);
  let submissions = 0;
  const provider = { async submit() { submissions += 1; throw new Error('不应直接提交'); } };
  const scheduler = new Scheduler(store, provider);
  scheduler.finalizeNext();
  await scheduler.stop();
  const missing = store.getJobTasks(job.id).find((task) => task.view_key === 'front');
  assert.equal(missing.status, 'queued');
  assert.equal(missing.remote_task_id, null);
  assert.equal(store.getJob(job.id).status, 'queued');
  const paths = await saveTaskImage(job, missing, fs.readFileSync(job.source_path));
  store.completeTask(missing.id, paths.tempPath, paths.outputPath, 'request-recovered-front');
  const recoveredScheduler = new Scheduler(store, provider);
  recoveredScheduler.tick();
  await recoveredScheduler.stop();
  assert.equal(store.getJob(job.id).status, 'succeeded');
  assert.equal(submissions, 0);
  const manifest = JSON.parse(fs.readFileSync(path.join(job.output_dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.views.find((view) => view.view === 'front').requestId, 'request-recovered-front');
  assert.equal(manifest.views.find((view) => view.view === 'back').requestId, null);
  assert.equal(manifest.views.find((view) => view.view === 'left').requestId, 'request-left');
  for (const [viewKey, hash] of oldHashes) {
    const filename = VIEWS.find((view) => view.key === viewKey).filename;
    assert.equal(fs.readFileSync(path.join(job.output_dir, filename)).toString('base64'), hash);
  }
});

test('建批后输出盘变满会在提交前阻止付费，恢复后原任务继续', async (t) => {
  const { store, admin } = harness('submit-output-disk');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'output-disk-job');
  fs.mkdirSync(job.output_dir, { recursive: true });
  let submissions = 0;
  const scheduler = new Scheduler(store, {
    async submit() { submissions += 1; return { remoteTaskId: 'disk-recovered-remote', requestId: 'disk-recovered-request' }; },
  });
  const statfs = fsp.statfs;
  fsp.statfs = async (target) => path.resolve(target) === path.resolve(job.output_dir)
    ? { bavail: 0, bfree: 0, blocks: 100 * 1024 * 1024, bsize: 1024 }
    : statfs(target);
  const queued = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(queued.id), true);
  try {
    await scheduler.submit(queued, store.getSettings());
  } finally {
    fsp.statfs = statfs;
  }
  const blocked = store.getJobTasks(job.id).find((task) => task.id === queued.id);
  assert.equal(blocked.status, 'queued');
  assert.equal(blocked.attempts, 0);
  assert.equal(submissions, 0);
  assert.match(blocked.error, /延迟付费提交/);

  store.db.prepare('UPDATE tasks SET next_poll_at = 0 WHERE id = ?').run(queued.id);
  const resumed = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(resumed.id), true);
  await scheduler.submit(resumed, store.getSettings());
  assert.equal(store.getJobTasks(job.id).find((task) => task.id === queued.id).status, 'submitted');
  assert.equal(submissions, 1);
});

test('提交异常白名单与本地持久化失败都不会自动重复付费', async (t) => {
  const { store, admin } = harness('submit-safety');
  t.after(() => store.close());
  const firstJob = createJob(store, admin.id, 'submit-persistence');
  const first = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(first.id), true);
  const scheduler = new Scheduler(store, {
    async submit() { return { remoteTaskId: 'accepted-remote-task', requestId: 'accepted-request' }; },
  });
  store.markSubmitted = () => { throw new Error('simulated database write failure'); };
  await scheduler.submit(first, store.getSettings());
  const preserved = store.getJobTasks(firstJob.id).find((task) => task.id === first.id);
  assert.equal(preserved.status, 'failed');
  assert.equal(preserved.remote_task_id, 'accepted-remote-task');
  assert.equal(preserved.attempts, 1);
  assert.match(preserved.error, /人工复核/);

  const secondJob = createJob(store, admin.id, 'submit-network-uncertain');
  const second = store.nextQueuedTask();
  assert.equal(store.claimForSubmit(second.id), true);
  scheduler.provider = { async submit() { throw new Error('connection reset after request'); } };
  await scheduler.submit(second, store.getSettings());
  const uncertain = store.getJobTasks(secondJob.id).find((task) => task.id === second.id);
  assert.equal(uncertain.status, 'failed');
  assert.equal(uncertain.remote_task_id, null);
  assert.equal(uncertain.attempts, 1);
});

test('PNG 缺 IDAT、CRC 错误或 chunk 越界都会被拒绝', async () => {
  const source = path.join(root, 'png-structure-source.png');
  createShirtPng(source);
  const valid = fs.readFileSync(source);
  assert.doesNotThrow(() => validateResultImage(valid));
  const interlacedPath = path.join(root, 'png-interlaced-valid.png');
  createInterlacedPng(interlacedPath);
  assert.doesNotThrow(() => validateResultImage(fs.readFileSync(interlacedPath)));

  const corrupted = Buffer.from(valid);
  const idatType = corrupted.indexOf(Buffer.from('IDAT'));
  assert.ok(idatType > 8);
  corrupted[idatType + 4] ^= 1;
  assert.throws(() => validateResultImage(corrupted), /完整 PNG/);

  const chunks = [valid.subarray(0, 8)];
  let offset = 8;
  while (offset < valid.length) {
    const end = offset + 12 + valid.readUInt32BE(offset);
    if (valid.toString('ascii', offset + 4, offset + 8) !== 'IDAT') chunks.push(valid.subarray(offset, end));
    offset = end;
  }
  assert.throws(() => validateResultImage(Buffer.concat(chunks)), /完整 PNG/);

  const outOfBounds = Buffer.from(valid);
  outOfBounds.writeUInt32BE(0x7fffffff, 0);
  assert.throws(() => validateResultImage(outOfBounds), (error) => {
    assert.match(error.message, /完整 PNG/);
    assert.equal(error.retryable, false);
    return true;
  });

  const signature = valid.subarray(0, 8);
  const indexedHeader = Buffer.alloc(13);
  indexedHeader.writeUInt32BE(1, 0);
  indexedHeader.writeUInt32BE(1, 4);
  indexedHeader[8] = 8;
  indexedHeader[9] = 3;
  const indexedData = pngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 0])));
  const indexedEnd = pngChunk('IEND', Buffer.alloc(0));
  const missingPalette = Buffer.concat([signature, pngChunk('IHDR', indexedHeader), indexedData, indexedEnd]);
  assert.throws(() => validateResultImage(missingPalette), /完整 PNG/);
  const withPalette = Buffer.concat([signature, pngChunk('IHDR', indexedHeader), pngChunk('PLTE', Buffer.from([20, 80, 140])), indexedData, indexedEnd]);
  assert.doesNotThrow(() => validateResultImage(withPalette));

  const unknownCritical = Buffer.concat([valid.subarray(0, -12), pngChunk('ABCD', Buffer.alloc(0)), valid.subarray(-12)]);
  assert.throws(() => validateResultImage(unknownCritical), /完整 PNG/);

  const idatStart = idatType - 4;
  const idatDataStart = idatType + 4;
  const idatDataEnd = idatDataStart + valid.readUInt32BE(idatStart);
  const idatData = valid.subarray(idatDataStart, idatDataEnd);
  const split = Math.max(1, Math.floor(idatData.length / 2));
  const nonConsecutive = Buffer.concat([
    valid.subarray(0, idatStart),
    pngChunk('IDAT', idatData.subarray(0, split)),
    pngChunk('tEXt', Buffer.from('key\0value')),
    pngChunk('IDAT', idatData.subarray(split)),
    valid.subarray(idatDataEnd + 4),
  ]);
  assert.throws(() => validateResultImage(nonConsecutive), /完整 PNG/);

  const tinyHeader = Buffer.alloc(13);
  tinyHeader.writeUInt32BE(1, 0);
  tinyHeader.writeUInt32BE(1, 4);
  tinyHeader[8] = 1;
  tinyHeader[9] = 0;
  tinyHeader[12] = 1;
  const tinyInterlaced = Buffer.concat([signature, pngChunk('IHDR', tinyHeader), indexedData, indexedEnd]);
  assert.doesNotThrow(() => validateResultImage(tinyInterlaced));
});

test('停止期间 worker 异常被回收，晚到回调不会启动新工作', async (t) => {
  const { store, admin } = harness('scheduler-shutdown');
  t.after(() => store.close());
  const job = createJob(store, admin.id, 'shutdown-job');
  const scheduler = new Scheduler(store, { async submit() { throw new Error('不应提交'); } });
  let rejectWorker;
  scheduler.track(new Promise((resolve, reject) => { rejectWorker = reject; }));
  const stopping = scheduler.stop();
  rejectWorker(new Error('expected late worker failure'));
  await stopping;
  assert.equal(scheduler.workers.size, 0);
  scheduler.tick();
  scheduler.finalizeNext();
  assert.equal(store.inflightCount(), 0);
  assert.equal(store.getJobTasks(job.id).filter((task) => task.status === 'queued').length, 8);
});
