import { finalizeJobFiles, saveTaskImage, diskUsage, isValidResultFile } from './files.js';

export class RateLimiter {
  constructor(windowMs) {
    this.windowMs = windowMs;
    this.timestamps = [];
  }

  canConsume(limit) {
    this.prune();
    return this.timestamps.length < Math.max(1, Number(limit) || 1);
  }

  consume() {
    this.prune();
    this.timestamps.push(Date.now());
  }

  prune() {
    const cutoff = Date.now() - this.windowMs;
    while (this.timestamps.length && this.timestamps[0] <= cutoff) this.timestamps.shift();
  }
}

export class Scheduler {
  constructor(store, provider) {
    this.store = store;
    this.provider = provider;
    this.submitLimiter = new RateLimiter(60000);
    this.pollLimiter = new RateLimiter(1000);
    this.submitting = new Set();
    this.polling = new Set();
    this.timer = null;
    this.workers = new Set();
    this.finalizing = false;
    this.storage = { ok: false, freeGb: 0, totalGb: 0, checkedAt: 0 };
    this.storageChecking = null;
    this.lastTimeoutCheck = 0;
    this.stopping = false;
  }

  start() {
    this.stopping = false;
    this.store.recover();
    this.timer = setInterval(() => this.tick(), 300);
    this.tick();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    while (this.workers.size) await Promise.allSettled([...this.workers]);
    if (this.storageChecking) await this.storageChecking;
  }

  track(promise) {
    this.workers.add(promise);
    const cleanup = () => this.workers.delete(promise);
    promise.then(cleanup, cleanup);
  }

  tick() {
    if (this.stopping) return;
    const config = this.store.getSettings();
    this.refreshStorage(config);
    if (Date.now() - this.lastTimeoutCheck >= 30000) {
      this.lastTimeoutCheck = Date.now();
      this.store.expireRemoteTasks(Number(config.remoteTimeoutMinutes) * 60000);
    }
    if (!config.queuePaused && this.storage.ok) this.dispatch(config);
    this.poll(config);
    this.finalizeNext();
  }

  refreshStorage(config) {
    if (this.storageChecking || Date.now() - this.storage.checkedAt < 15000) return;
    this.storageChecking = diskUsage().then((usage) => {
      this.storage = {
        ...usage,
        minimumFreeGb: Number(config.minFreeGb),
        ok: usage.freeGb >= Number(config.minFreeGb),
        checkedAt: Date.now(),
      };
    }).catch((error) => {
      this.storage = { ...this.storage, ok: false, error: error.message, checkedAt: Date.now() };
    }).finally(() => { this.storageChecking = null; });
  }

  dispatch(config) {
    if (this.stopping) return;
    let inflight = this.store.inflightCount();
    while (
      inflight < Number(config.maxInflight) &&
      this.submitting.size < Math.min(8, Number(config.maxInflight)) &&
      this.submitLimiter.canConsume(config.submitRpm)
    ) {
      const task = this.store.nextQueuedTask();
      if (!task || !this.store.claimForSubmit(task.id)) break;
      this.submitLimiter.consume();
      this.submitting.add(task.id);
      inflight += 1;
      this.track(this.submit(task, config).finally(() => this.submitting.delete(task.id)));
    }
  }

  async submit(task, config) {
    try {
      const [outputDisk, stagingDisk] = await Promise.all([diskUsage(task.output_dir), diskUsage()]);
      if (Math.min(outputDisk.freeGb, stagingDisk.freeGb) < Number(config.minFreeGb)) {
        this.store.deferSubmission(task.id, '实际输出盘或暂存盘空间不足，已延迟付费提交；释放空间后自动继续');
        return;
      }
    } catch (error) {
      this.store.deferSubmission(task.id, `无法确认输出盘空间，已延迟付费提交: ${error.message}`);
      return;
    }
    let result;
    try {
      result = await this.provider.submit(task);
    } catch (error) {
      const retry = error.retryable === true && task.attempts < Number(config.maxRetries);
      const delay = Math.min(60000, 2000 * 2 ** Math.max(0, task.attempts - 1)) + Math.random() * 1000;
      this.store.releaseSubmission(task.id, error.message, retry, delay);
      return;
    }
    try {
      this.store.markSubmitted(task.id, result.remoteTaskId, result.requestId);
    } catch (error) {
      this.store.releaseSubmission(task.id, `云端任务已返回但本地保存失败，请人工复核: ${error.message}`, false, 0, result.remoteTaskId);
    }
  }

  poll(config) {
    if (this.stopping) return;
    while (this.polling.size < 5 && this.pollLimiter.canConsume(config.pollRps)) {
      const task = this.store.nextTaskToPoll();
      if (!task || !this.store.claimForPoll(task.id)) break;
      this.pollLimiter.consume();
      this.polling.add(task.id);
      this.track(this.pollTask(task, config).finally(() => this.polling.delete(task.id)));
    }
  }

  async pollTask(task, config) {
    let result;
    if (task.result_ready && task.result_url) {
      result = { status: 'SUCCEEDED', url: task.result_url, requestId: task.request_id };
    } else {
      try {
        result = await this.provider.poll(task);
      } catch (error) {
        this.store.markPollError(task.id, error.message, Math.min(60000, config.pollIntervalMs * (task.poll_errors + 1)));
        return;
      }
    }

    if (['PENDING', 'RUNNING'].includes(result.status)) {
      this.store.markRemoteStatus(task.id, result.status, result.requestId, config.pollIntervalMs);
      return;
    }

    if (result.status === 'SUCCEEDED' || task.result_ready) {
      this.store.markResultReady(task.id, result.requestId, result.url);
      this.store.markDownloading(task.id);
      const job = this.store.getJob(task.job_id);
      try {
        const [outputDisk, stagingDisk] = await Promise.all([diskUsage(job.output_dir), diskUsage()]);
        if (!this.storage.ok || Math.min(outputDisk.freeGb, stagingDisk.freeGb) < Number(config.minFreeGb)) {
          this.store.markPollError(task.id, '磁盘可用空间不足，已保留云端成功结果并暂停下载；释放空间后自动继续', 30000);
          return;
        }
        const buffer = await this.provider.download(task, result.url);
        const paths = await saveTaskImage(job, task, buffer);
        this.store.completeTask(task.id, paths.tempPath, paths.outputPath, result.requestId);
      } catch (error) {
        const retry = error.retryable !== false && task.download_attempts + 1 < Number(config.maxRetries);
        const message = retry ? error.message : `${error.message}；云端任务和结果状态已保留，人工重试仅恢复下载，不重新提交生成`;
        this.store.markDownloadError(task.id, message, retry, Math.min(60000, config.pollIntervalMs * 2 ** task.download_attempts));
        return;
      }
      this.finalizeNext();
      return;
    }

    const message = result.error || `百炼任务状态: ${result.status}`;
    const retry = task.retries < Number(config.maxRetries) && !['CANCELED', 'UNKNOWN'].includes(result.status);
    this.store.failRemoteTask(task.id, message, retry, Math.min(60000, 3000 * 2 ** task.retries));
  }

  finalizeNext() {
    if (this.stopping || this.finalizing) return;
    const job = this.store.nextFinalizingJob();
    if (!job) return;
    this.finalizing = true;
    this.track((async () => {
      try {
        const [outputDisk, stagingDisk] = await Promise.all([diskUsage(job.output_dir), diskUsage()]);
        if (Math.min(outputDisk.freeGb, stagingDisk.freeGb) < Number(this.store.getSettings().minFreeGb)) {
          throw new Error('磁盘空间不足，已保留全部暂存结果，释放空间后可继续归档');
        }
        const tasks = this.store.getJobTasks(job.id);
        const missing = tasks.filter((task) => !isValidResultFile(task.temp_path) && !isValidResultFile(task.output_path));
        if (missing.length && missing.every((task) => !task.remote_task_id && !task.temp_path && !task.result_ready)) {
          this.store.requeueExistingTasks(job.id, missing.map((task) => task.id));
          return;
        }
        await finalizeJobFiles(job, tasks);
        this.store.completeJob(job.id, job.output_dir);
      } catch (error) {
        this.store.markJobFailed(job.id, error.message);
      } finally {
        this.finalizing = false;
      }
    })());
  }
}
