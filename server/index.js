import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { ROOT_DIR, DATA_DIR, STAGING_DIR } from './config.js';
import { Store } from './db.js';
import { DashScopeProvider, MockProvider } from './provider.js';
import { Scheduler } from './scheduler.js';
import { createApiRouter, apiErrorHandler } from './routes.js';
import { createDailyBackup } from './maintenance.js';

function acquireDataLock() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const lockPath = path.join(DATA_DIR, '.service.lock');
  const owner = crypto.randomUUID();
  const claim = () => {
    const descriptor = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, owner }));
    fs.closeSync(descriptor);
  };
  try {
    claim();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let pid = 0;
    try { pid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid; } catch { /* stale or incomplete lock */ }
    let running = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); running = true; } catch (error) { running = error.code === 'EPERM'; }
    }
    if (running) throw new Error('此数据目录已有一个生产服务在运行，请勿重复启动；可在原服务页面继续操作。');
    fs.unlinkSync(lockPath);
    claim();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (JSON.parse(fs.readFileSync(lockPath, 'utf8')).owner === owner) fs.unlinkSync(lockPath);
    } catch { /* already released */ }
  };
}

export async function createApplication({ dev = false, mock = false } = {}) {
  const releaseLock = acquireDataLock();
  let store;
  let backupTimer;
  let runtime;
  try {
    fs.mkdirSync(STAGING_DIR, { recursive: true });
    store = new Store(DATA_DIR);
    runtime = { backupBusy: false, backupError: '', backupPromise: null };
    function backupDaily() {
      if (runtime.backupBusy) return runtime.backupPromise;
      runtime.backupBusy = true;
      const operation = (async () => {
        try {
          await createDailyBackup(store, DATA_DIR);
          runtime.backupError = '';
        } catch (error) {
          runtime.backupError = error.message;
          console.error(`数据库自动备份失败: ${error.message}`);
        } finally {
          runtime.backupBusy = false;
          if (runtime.backupPromise === operation) runtime.backupPromise = null;
        }
      })();
      runtime.backupPromise = operation;
      return operation;
    }
    await backupDaily();
    backupTimer = setInterval(backupDaily, 6 * 60 * 60 * 1000);
    backupTimer.unref();
    const provider = mock ? new MockProvider() : new DashScopeProvider(store);
    const scheduler = new Scheduler(store, provider);
    const app = express();
    app.disable('x-powered-by');
    app.use(express.json({ limit: '2mb' }));
    app.use('/api', createApiRouter({ store, scheduler, mockMode: mock, runtime }));
    app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));
    app.use(apiErrorHandler);

    if (dev) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({ root: ROOT_DIR, server: { middlewareMode: true }, appType: 'spa' });
      app.use(vite.middlewares);
    } else {
      const dist = path.join(ROOT_DIR, 'dist');
      if (!fs.existsSync(dist)) throw new Error('尚未构建网页，请先运行 npm run build');
      app.use(express.static(dist));
      app.use((req, res) => res.sendFile(path.join(dist, 'index.html')));
    }

    const server = http.createServer(app);
    scheduler.start();
    return { app, server, store, scheduler, provider, releaseLock, backupTimer, runtime };
  } catch (error) {
    if (backupTimer) clearInterval(backupTimer);
    if (runtime?.backupPromise) await runtime.backupPromise;
    if (store) store.close();
    releaseLock();
    throw error;
  }
}

async function main() {
  const dev = process.argv.includes('--dev');
  const mock = process.argv.includes('--mock') || process.env.OCTA_MOCK === 'true';
  const port = Number(process.env.PORT || 5173);
  const host = process.env.HOST || '127.0.0.1';
  const { server, scheduler, store, releaseLock, backupTimer, runtime } = await createApplication({ dev, mock });
  server.listen(port, host, () => {
    console.log(`\n八面 OCTA 已启动: http://${host}:${port}`);
    console.log(mock ? '当前为演示模式，不调用百炼、不产生模型费用。\n' : '当前为真实模型模式，生成图片会产生百炼费用。\n');
  });
  const shutdown = () => {
    clearInterval(backupTimer);
    const stopped = scheduler.stop();
    server.close(async () => {
      await stopped;
      if (runtime.backupPromise) await runtime.backupPromise.catch(() => {});
      store.close();
      releaseLock();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(ROOT_DIR, 'server', 'index.js')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
