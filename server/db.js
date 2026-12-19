import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, DEFAULT_SETTINGS } from './config.js';
import { VIEWS, buildViewPrompt } from './views.js';

const now = () => Date.now();
const id = () => crypto.randomUUID();

export class Store {
  constructor(dataDir = DATA_DIR) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(`${dataDir}/octaview.db`);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
    const insert = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insert.run(key, JSON.stringify(value));
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
        daily_quota INTEGER NOT NULL DEFAULT 500,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        model TEXT NOT NULL,
        size TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id),
        source_path TEXT NOT NULL,
        source_name TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        source_size INTEGER NOT NULL,
        output_dir TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        model TEXT NOT NULL,
        size TEXT NOT NULL,
        base_prompt TEXT NOT NULL,
        options_json TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id),
        view_key TEXT NOT NULL,
        view_label TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        remote_task_id TEXT,
        request_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        retries INTEGER NOT NULL DEFAULT 0,
        poll_errors INTEGER NOT NULL DEFAULT 0,
        next_poll_at INTEGER NOT NULL DEFAULT 0,
        temp_path TEXT,
        output_path TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        UNIQUE(job_id, view_key)
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(status, next_poll_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_job ON tasks(job_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_user_created ON jobs(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_batch ON jobs(batch_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_source ON jobs(source_path, source_hash, status);
      CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
    `);
    this.db.prepare("DELETE FROM settings WHERE key = 'apiKeyEncrypted'").run();
    const userColumns = new Set(this.db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
    if (!userColumns.has('max_concurrent')) this.db.exec('ALTER TABLE users ADD COLUMN max_concurrent INTEGER NOT NULL DEFAULT 10');
    if (!userColumns.has('priority')) this.db.exec('ALTER TABLE users ADD COLUMN priority INTEGER NOT NULL DEFAULT 3');
    if (!userColumns.has('last_scheduled_at')) this.db.exec('ALTER TABLE users ADD COLUMN last_scheduled_at INTEGER NOT NULL DEFAULT 0');
    const taskColumns = new Set(this.db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name));
    if (!taskColumns.has('submitted_at')) this.db.exec('ALTER TABLE tasks ADD COLUMN submitted_at INTEGER');
    if (!taskColumns.has('result_ready')) this.db.exec('ALTER TABLE tasks ADD COLUMN result_ready INTEGER NOT NULL DEFAULT 0');
    if (!taskColumns.has('result_url')) this.db.exec('ALTER TABLE tasks ADD COLUMN result_url TEXT');
    if (!taskColumns.has('download_attempts')) this.db.exec('ALTER TABLE tasks ADD COLUMN download_attempts INTEGER NOT NULL DEFAULT 0');
    this.db.prepare('UPDATE tasks SET submitted_at = COALESCE(submitted_at, created_at) WHERE remote_task_id IS NOT NULL').run();
  }

  transaction(callback) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  getSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    return Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value)]));
  }

  setSettings(values) {
    const statement = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    this.transaction(() => {
      for (const [key, value] of Object.entries(values)) statement.run(key, JSON.stringify(value));
    });
  }

  countUsers() {
    return this.db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  }

  createUser({ username, displayName, passwordHash, role = 'member', dailyQuota = 500, maxConcurrent = 10, priority = 3 }) {
    const user = { id: id(), username, displayName, passwordHash, role, dailyQuota, maxConcurrent, priority, createdAt: now() };
    const schedulingStart = this.db.prepare('SELECT MIN(last_scheduled_at) AS value FROM users WHERE active = 1').get().value || 0;
    this.db.prepare('INSERT INTO users (id, username, display_name, password_hash, role, daily_quota, max_concurrent, priority, last_scheduled_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, username, displayName, passwordHash, role, dailyQuota, maxConcurrent, priority, schedulingStart, user.createdAt);
    return this.getUserById(user.id);
  }

  getUserById(userId) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  }

  getUserByUsername(username) {
    return this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
  }

  listUsers() {
    return this.db.prepare(`
      SELECT u.id, u.username, u.display_name, u.role, u.daily_quota, u.max_concurrent, u.priority, u.active, u.created_at,
        (SELECT COUNT(*) FROM jobs j WHERE j.user_id = u.id AND j.created_at >= ?) AS today_jobs,
        (SELECT COUNT(*) FROM jobs j WHERE j.user_id = u.id) AS total_jobs
      FROM users u ORDER BY u.role = 'member', u.created_at
    `).all(startOfToday());
  }

  updateUser(userId, values) {
    const allowed = { displayName: 'display_name', dailyQuota: 'daily_quota', maxConcurrent: 'max_concurrent', priority: 'priority', active: 'active', passwordHash: 'password_hash' };
    const entries = Object.entries(values).filter(([key]) => allowed[key]);
    if (!entries.length) return this.getUserById(userId);
    const sql = entries.map(([key]) => `${allowed[key]} = ?`).join(', ');
    this.db.prepare(`UPDATE users SET ${sql} WHERE id = ?`).run(...entries.map(([, value]) => value), userId);
    return this.getUserById(userId);
  }

  createSession(userId, tokenHash, maxAgeMs) {
    const createdAt = now();
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(createdAt);
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(tokenHash, userId, createdAt + maxAgeMs, createdAt);
  }

  getSessionUser(tokenHash) {
    return this.db.prepare(`
      SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
    `).get(tokenHash, now());
  }

  deleteSession(tokenHash) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteUserSessions(userId) {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  dailyCreated(userId, timestamp = startOfToday()) {
    return this.db.prepare('SELECT COUNT(*) AS count FROM jobs WHERE user_id = ? AND created_at >= ?').get(userId, timestamp).count;
  }

  findSuccessfulSource(sourcePath, sourceHash = '') {
    return this.db.prepare(`
      SELECT * FROM jobs WHERE status = 'succeeded' AND (source_path = ? OR (? != '' AND source_hash = ?))
      ORDER BY completed_at DESC LIMIT 1
    `).get(sourcePath, sourceHash, sourceHash);
  }

  createBatch({ userId, name, items, config }) {
    const createdAt = now();
    return this.transaction(() => {
      const skipped = [];
      const pending = [];
      const seenHashes = new Set();
      const seenOutputs = new Set();
      const activeStatement = this.db.prepare("SELECT id FROM jobs WHERE status != 'succeeded' AND (source_hash = ? OR source_path = ? OR output_dir = ?) LIMIT 1");
      for (const item of items) {
        const sourcePath = path.resolve(item.sourcePath);
        const outputDir = path.resolve(item.outputDir);
        if (seenHashes.has(item.sourceHash) || seenOutputs.has(outputDir)) {
          skipped.push({ path: sourcePath, reason: '本批次中已选择，重复项未创建任务' });
          continue;
        }
        seenHashes.add(item.sourceHash);
        seenOutputs.add(outputDir);
        if (activeStatement.get(item.sourceHash, sourcePath, outputDir)) {
          skipped.push({ path: sourcePath, reason: '相同原图已有待处理或待复核任务，未重复创建付费任务' });
          continue;
        }
        pending.push({ ...item, sourcePath, outputDir });
      }
      if (!pending.length) return { batch: null, jobs: [], skipped };
      const user = this.getUserById(userId);
      const used = this.dailyCreated(userId);
      if (used + pending.length > user.daily_quota) {
        const error = new Error(`今日原图额度不足：已建任务 ${used} 件，本批待生成 ${pending.length} 件，额度 ${user.daily_quota} 件；跳过项不占额度`);
        error.status = 429;
        throw error;
      }
      const batchId = id();
      this.db.prepare('INSERT INTO batches (id, user_id, name, model, size, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(batchId, userId, name, config.model, config.size, createdAt);
      const jobStatement = this.db.prepare(`
        INSERT INTO jobs (id, batch_id, user_id, source_path, source_name, source_hash, source_size, output_dir,
          status, model, size, base_prompt, options_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
      `);
      const taskStatement = this.db.prepare(`
        INSERT INTO tasks (id, job_id, user_id, view_key, view_label, prompt, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const existingTaskStatement = this.db.prepare(`
        INSERT INTO tasks (id, job_id, user_id, view_key, view_label, prompt, status, output_path, created_at, updated_at, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?)
      `);
      const jobs = [];
      for (const item of pending) {
        const jobId = id();
        const optionsJson = JSON.stringify({
          negativePrompt: config.negativePrompt,
          promptExtend: config.promptExtend,
          enableThinking: config.enableThinking,
          watermark: config.watermark,
        });
        jobStatement.run(jobId, batchId, userId, item.sourcePath, item.sourceName, item.sourceHash,
          item.sourceSize, item.outputDir, config.model, config.size, config.basePrompt, optionsJson, createdAt, createdAt);
        for (const view of VIEWS) {
          if (item.existingViews?.includes(view.key)) {
            existingTaskStatement.run(id(), jobId, userId, view.key, view.label, buildViewPrompt(config.basePrompt, view), path.join(item.outputDir, view.filename), createdAt, createdAt, createdAt);
          } else {
            taskStatement.run(id(), jobId, userId, view.key, view.label, buildViewPrompt(config.basePrompt, view), createdAt, createdAt);
          }
        }
        jobs.push(this.getJob(jobId));
      }
      return { batch: this.getBatch(batchId), jobs, skipped };
    });
  }

  getBatch(batchId) {
    return this.db.prepare('SELECT * FROM batches WHERE id = ?').get(batchId);
  }

  getJob(jobId) {
    return this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  }

  getJobForUser(jobId, user) {
    return user.role === 'admin'
      ? this.getJob(jobId)
      : this.db.prepare('SELECT * FROM jobs WHERE id = ? AND user_id = ?').get(jobId, user.id);
  }

  getJobTasks(jobId) {
    return this.db.prepare("SELECT * FROM tasks WHERE job_id = ? ORDER BY CASE view_key WHEN 'front' THEN 1 WHEN 'back' THEN 2 WHEN 'left' THEN 3 WHEN 'right' THEN 4 WHEN 'top' THEN 5 WHEN 'bottom' THEN 6 WHEN 'front_side' THEN 7 ELSE 8 END").all(jobId);
  }

  nextQueuedTask() {
    return this.db.prepare(`
      SELECT t.*, j.source_path, j.source_name, j.output_dir, j.model, j.size, j.options_json
      FROM tasks t JOIN jobs j ON j.id = t.job_id JOIN users u ON u.id = t.user_id
      WHERE t.status = 'queued' AND t.next_poll_at <= ? AND j.status IN ('queued', 'running') AND u.active = 1
        AND (SELECT COUNT(*) FROM tasks active WHERE active.user_id = u.id AND active.status IN ('submitting', 'submitted', 'running', 'polling', 'downloading')) < u.max_concurrent
      ORDER BY COALESCE(u.last_scheduled_at, 0), u.priority DESC, t.created_at, t.view_key LIMIT 1
    `).get(now());
  }

  claimForSubmit(taskId) {
    const timestamp = now();
    const result = this.db.prepare("UPDATE tasks SET status = 'submitting', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'").run(timestamp, taskId);
    if (result.changes) {
      const task = this.db.prepare('SELECT job_id, user_id FROM tasks WHERE id = ?').get(taskId);
      this.db.prepare("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?").run(timestamp, task.job_id);
      this.db.prepare('UPDATE users SET last_scheduled_at = COALESCE(last_scheduled_at, 0) + 60.0 / priority WHERE id = ?').run(task.user_id);
    }
    return result.changes === 1;
  }

  markSubmitted(taskId, remoteTaskId, requestId) {
    this.db.prepare("UPDATE tasks SET status = 'submitted', remote_task_id = ?, request_id = ?, submitted_at = ?, next_poll_at = ?, error = NULL, updated_at = ? WHERE id = ?")
      .run(remoteTaskId, requestId || null, now(), now() + 1500, now(), taskId);
  }

  releaseSubmission(taskId, error, retry, delayMs, remoteTaskId = null) {
    const timestamp = now();
    const status = retry ? 'queued' : 'failed';
    this.db.prepare('UPDATE tasks SET status = ?, remote_task_id = ?, submitted_at = NULL, error = ?, next_poll_at = ?, updated_at = ? WHERE id = ?')
      .run(status, retry ? null : remoteTaskId, error, timestamp + delayMs, timestamp, taskId);
    if (!retry) this.markJobFailedByTask(taskId, error);
  }

  deferSubmission(taskId, error, delayMs = 30000) {
    const timestamp = now();
    this.db.prepare("UPDATE tasks SET status = 'queued', attempts = MAX(0, attempts - 1), error = ?, next_poll_at = ?, updated_at = ? WHERE id = ? AND status = 'submitting'")
      .run(error, timestamp + delayMs, timestamp, taskId);
  }

  inflightCount() {
    return this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status IN ('submitting', 'submitted', 'running', 'polling', 'downloading')").get().count;
  }

  nextTaskToPoll() {
    return this.db.prepare("SELECT * FROM tasks WHERE status IN ('submitted', 'running') AND remote_task_id IS NOT NULL AND next_poll_at <= ? ORDER BY next_poll_at LIMIT 1").get(now());
  }

  claimForPoll(taskId) {
    return this.db.prepare("UPDATE tasks SET status = 'polling', updated_at = ? WHERE id = ? AND status IN ('submitted', 'running')").run(now(), taskId).changes === 1;
  }

  markRemoteStatus(taskId, status, requestId, delayMs) {
    this.db.prepare('UPDATE tasks SET status = ?, request_id = COALESCE(?, request_id), next_poll_at = ?, poll_errors = 0, updated_at = ? WHERE id = ?')
      .run(status === 'RUNNING' ? 'running' : 'submitted', requestId || null, now() + delayMs, now(), taskId);
  }

  markPollError(taskId, error, delayMs) {
    this.db.prepare("UPDATE tasks SET status = 'submitted', error = ?, next_poll_at = ?, poll_errors = poll_errors + 1, updated_at = ? WHERE id = ?")
      .run(error, now() + delayMs, now(), taskId);
  }

  markResultReady(taskId, requestId, resultUrl = null) {
    this.db.prepare(`UPDATE tasks SET status = 'submitted', result_ready = 1, result_url = COALESCE(?, result_url),
      download_attempts = CASE WHEN result_ready = 1 THEN download_attempts ELSE 0 END,
      request_id = COALESCE(?, request_id), next_poll_at = ?, updated_at = ? WHERE id = ?`)
      .run(resultUrl || null, requestId || null, now(), now(), taskId);
  }

  markDownloading(taskId) {
    this.db.prepare("UPDATE tasks SET status = 'downloading', updated_at = ? WHERE id = ?").run(now(), taskId);
  }

  markDownloadError(taskId, error, retry, delayMs) {
    const timestamp = now();
    const status = retry ? 'submitted' : 'failed';
    this.db.prepare('UPDATE tasks SET status = ?, download_attempts = download_attempts + 1, error = ?, next_poll_at = ?, updated_at = ? WHERE id = ?')
      .run(status, error, retry ? timestamp + delayMs : 0, timestamp, taskId);
    if (!retry) this.markJobFailedByTask(taskId, error);
  }

  completeTask(taskId, tempPath, outputPath, requestId) {
    const timestamp = now();
    this.db.prepare("UPDATE tasks SET status = 'succeeded', temp_path = ?, output_path = ?, request_id = COALESCE(?, request_id), error = NULL, completed_at = ?, updated_at = ? WHERE id = ?")
      .run(tempPath, outputPath, requestId || null, timestamp, timestamp, taskId);
  }

  requeueExistingTasks(jobId, taskIds) {
    return this.transaction(() => {
      const statement = this.db.prepare(`UPDATE tasks SET status = 'queued', output_path = NULL, request_id = NULL,
        attempts = 0, retries = 0, poll_errors = 0, download_attempts = 0, next_poll_at = 0,
        error = '本地已有图片在建批后被删除或损坏，已自动补回缺失视角', completed_at = NULL, updated_at = ?
        WHERE id = ? AND job_id = ? AND status = 'succeeded' AND remote_task_id IS NULL AND temp_path IS NULL AND result_ready = 0`);
      let changed = 0;
      for (const taskId of taskIds) changed += statement.run(now(), taskId, jobId).changes;
      if (changed) this.db.prepare("UPDATE jobs SET status = 'queued', error = NULL, completed_at = NULL, updated_at = ? WHERE id = ?").run(now(), jobId);
      return changed;
    });
  }

  failRemoteTask(taskId, error, retry, delayMs) {
    const timestamp = now();
    if (retry) {
      this.db.prepare("UPDATE tasks SET status = 'queued', remote_task_id = NULL, submitted_at = NULL, retries = retries + 1, next_poll_at = ?, error = ?, updated_at = ? WHERE id = ?")
        .run(timestamp + delayMs, error, timestamp, taskId);
    } else {
      this.db.prepare("UPDATE tasks SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(error, timestamp, taskId);
      this.markJobFailedByTask(taskId, error);
    }
  }

  markJobFailedByTask(taskId, error) {
    const task = this.db.prepare('SELECT job_id FROM tasks WHERE id = ?').get(taskId);
    this.db.prepare("UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status != 'succeeded'").run(error, now(), task.job_id);
  }

  completeJob(jobId, outputDir) {
    const timestamp = now();
    this.transaction(() => {
      this.db.prepare("UPDATE jobs SET status = 'succeeded', output_dir = ?, error = NULL, completed_at = ?, updated_at = ? WHERE id = ?")
        .run(outputDir, timestamp, timestamp, jobId);
      const batch = this.db.prepare('SELECT batch_id FROM jobs WHERE id = ?').get(jobId);
      const remaining = this.db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE batch_id = ? AND status != 'succeeded'").get(batch.batch_id).count;
      if (!remaining) this.db.prepare('UPDATE batches SET completed_at = ? WHERE id = ?').run(timestamp, batch.batch_id);
    });
  }

  jobSucceededTaskCount(jobId) {
    return this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE job_id = ? AND status = 'succeeded'").get(jobId).count;
  }

  retryJob(jobId) {
    const timestamp = now();
    return this.transaction(() => {
      this.db.prepare("UPDATE tasks SET status = 'submitted', submitted_at = CASE WHEN result_ready = 1 THEN submitted_at ELSE ? END, result_url = NULL, error = NULL, attempts = 0, retries = 0, poll_errors = 0, download_attempts = 0, next_poll_at = 0, updated_at = ? WHERE job_id = ? AND status = 'failed' AND remote_task_id IS NOT NULL")
        .run(timestamp, timestamp, jobId);
      this.db.prepare("UPDATE tasks SET status = 'queued', submitted_at = NULL, result_ready = 0, result_url = NULL, error = NULL, attempts = 0, retries = 0, poll_errors = 0, download_attempts = 0, next_poll_at = 0, updated_at = ? WHERE job_id = ? AND status = 'failed' AND remote_task_id IS NULL")
        .run(timestamp, jobId);
      const remaining = this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE job_id = ? AND status != 'succeeded'").get(jobId).count;
      this.db.prepare("UPDATE jobs SET status = ?, error = NULL, completed_at = NULL, updated_at = ? WHERE id = ?").run(remaining ? 'queued' : 'running', timestamp, jobId);
      return this.getJobTasks(jobId);
    });
  }

  recover() {
    const timestamp = now();
    const uncertain = this.db.prepare("SELECT id FROM tasks WHERE status = 'submitting'").all();
    this.transaction(() => {
      const message = '服务中断时提交结果不确定，已停止自动重试；请核对云端记录后手动重试，避免重复计费';
      for (const task of uncertain) {
        this.db.prepare("UPDATE tasks SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'submitting'").run(message, timestamp, task.id);
        this.markJobFailedByTask(task.id, message);
      }
      this.db.prepare("UPDATE tasks SET status = 'submitted', next_poll_at = ?, updated_at = ? WHERE status IN ('polling', 'downloading') AND remote_task_id IS NOT NULL").run(timestamp, timestamp);
      this.db.prepare('UPDATE tasks SET submitted_at = COALESCE(submitted_at, created_at) WHERE remote_task_id IS NOT NULL').run();
    });
    return { uncertainSubmissions: uncertain.length };
  }

  expireRemoteTasks(timeoutMs) {
    const cutoff = now() - timeoutMs;
    const tasks = this.db.prepare("SELECT id FROM tasks WHERE status IN ('submitted', 'running') AND result_ready = 0 AND submitted_at > 0 AND submitted_at < ?").all(cutoff);
    this.transaction(() => {
      const message = `云端任务超过 ${Math.round(timeoutMs / 60000)} 分钟仍未完成，已转入人工复核，未自动重复提交`;
      for (const task of tasks) {
        this.db.prepare("UPDATE tasks SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status IN ('submitted', 'running')").run(message, now(), task.id);
        this.markJobFailedByTask(task.id, message);
      }
    });
    return tasks.length;
  }

  markJobFailed(jobId, error) {
    this.db.prepare("UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status != 'succeeded'").run(`归档失败：${error}`, now(), jobId);
  }

  nextFinalizingJob() {
    return this.db.prepare(`
      SELECT j.* FROM jobs j
      WHERE j.status != 'succeeded' AND (j.status != 'failed' OR j.updated_at <= ?)
        AND (SELECT COUNT(*) FROM tasks t WHERE t.job_id = j.id AND t.status = 'succeeded') = 8
      ORDER BY j.created_at LIMIT 1
    `).get(now() - 30000);
  }

  listBatches(user, limit = 50) {
    const where = user.role === 'admin' ? '' : 'WHERE b.user_id = ?';
    const params = user.role === 'admin' ? [limit] : [user.id, limit];
    return this.db.prepare(`
      SELECT b.*, u.display_name, COUNT(DISTINCT j.id) AS job_count,
        COUNT(t.id) AS task_count,
        SUM(CASE WHEN t.status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded_tasks,
        SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed_tasks,
        SUM(CASE WHEN j.status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded_jobs
      FROM batches b JOIN users u ON u.id = b.user_id JOIN jobs j ON j.batch_id = b.id JOIN tasks t ON t.job_id = j.id
      ${where} GROUP BY b.id ORDER BY b.created_at DESC LIMIT ?
    `).all(...params);
  }

  listJobs(user, { status = '', search = '', page = 1, pageSize = 30, batchId = '', userId = '', paginate = true } = {}) {
    const conditions = [];
    const params = [];
    if (user.role !== 'admin') {
      conditions.push('j.user_id = ?');
      params.push(user.id);
    } else if (userId) {
      conditions.push('j.user_id = ?');
      params.push(userId);
    }
    if (status === 'active') conditions.push("j.status IN ('queued', 'running')");
    else if (status === 'history') conditions.push("j.status IN ('succeeded', 'failed')");
    else if (status) {
      conditions.push('j.status = ?');
      params.push(status);
    }
    if (batchId) {
      conditions.push('j.batch_id = ?');
      params.push(batchId);
    }
    if (search) {
      conditions.push('(j.source_name LIKE ? OR j.output_dir LIKE ? OR u.display_name LIKE ?)');
      const term = `%${search}%`;
      params.push(term, term, term);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const offset = (Math.max(1, page) - 1) * pageSize;
    const total = this.db.prepare(`SELECT COUNT(*) AS count FROM jobs j JOIN users u ON u.id = j.user_id ${where}`).get(...params).count;
    const rows = this.db.prepare(`
      SELECT j.*, u.display_name, u.username,
        (SELECT COUNT(*) FROM tasks t WHERE t.job_id = j.id AND t.status = 'succeeded') AS succeeded_tasks,
        (SELECT COUNT(*) FROM tasks t WHERE t.job_id = j.id AND t.status = 'failed') AS failed_tasks
      FROM jobs j JOIN users u ON u.id = j.user_id ${where}
      ORDER BY j.created_at DESC ${paginate ? 'LIMIT ? OFFSET ?' : ''}
    `).all(...params, ...(paginate ? [pageSize, offset] : []));
    return { rows, total, page, pageSize };
  }

  dashboardStats(user) {
    const start = startOfToday();
    const jobsRow = user.role === 'admin'
      ? this.db.prepare('SELECT COUNT(*) AS count FROM jobs WHERE created_at >= ?').get(start)
      : this.db.prepare('SELECT COUNT(*) AS count FROM jobs WHERE created_at >= ? AND user_id = ?').get(start, user.id);
    const outputsRow = user.role === 'admin'
      ? this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'succeeded' AND completed_at >= ?").get(start)
      : this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'succeeded' AND completed_at >= ? AND user_id = ?").get(start, user.id);
    const queuedRow = user.role === 'admin'
      ? this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status IN ('queued', 'submitting', 'submitted', 'running', 'polling', 'downloading')").get()
      : this.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status IN ('queued', 'submitting', 'submitted', 'running', 'polling', 'downloading') AND user_id = ?").get(user.id);
    const terminalRow = user.role === 'admin'
      ? this.db.prepare("SELECT SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM tasks WHERE created_at >= ?").get(start)
      : this.db.prepare("SELECT SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM tasks WHERE created_at >= ? AND user_id = ?").get(start, user.id);
    return {
      todayJobs: jobsRow.count,
      todayOutputs: outputsRow.count,
      queuedTasks: queuedRow.count,
      succeededTasks: terminalRow.succeeded || 0,
      failedTasks: terminalRow.failed || 0,
      inflightTasks: this.inflightCount(),
    };
  }
}

export function startOfToday() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role,
    dailyQuota: user.daily_quota,
    maxConcurrent: user.max_concurrent,
    priority: user.priority,
    active: Boolean(user.active),
    createdAt: user.created_at,
    todayJobs: user.today_jobs,
    totalJobs: user.total_jobs,
  };
}

export function serializeTask(task) {
  return {
    id: task.id,
    jobId: task.job_id,
    viewKey: task.view_key,
    viewLabel: task.view_label,
    status: task.status,
    remoteTaskId: task.remote_task_id,
    requestId: task.request_id,
    attempts: task.attempts,
    retries: task.retries,
    resultReady: Boolean(task.result_ready),
    error: task.error,
    hasImage: task.status === 'succeeded',
    outputPath: task.output_path,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
    completedAt: task.completed_at,
  };
}

export function serializeJob(job, tasks = []) {
  return {
    id: job.id,
    batchId: job.batch_id,
    userId: job.user_id,
    displayName: job.display_name,
    username: job.username,
    sourcePath: job.source_path,
    sourceName: job.source_name,
    sourceHash: job.source_hash,
    outputDir: job.output_dir,
    status: job.status,
    model: job.model,
    size: job.size,
    basePrompt: job.base_prompt,
    error: job.error,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    completedAt: job.completed_at,
    succeededTasks: job.succeeded_tasks ?? tasks.filter((task) => task.status === 'succeeded').length,
    failedTasks: job.failed_tasks ?? tasks.filter((task) => task.status === 'failed').length,
    tasks: tasks.map(serializeTask),
  };
}
