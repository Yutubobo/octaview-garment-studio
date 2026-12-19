import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'octaview-backup-'));
process.env.OCTA_DATA_DIR = path.join(root, 'data');
const { Store } = await import('../server/db.js');
const { createDatabaseBackup, listBackups } = await import('../server/maintenance.js');

test('数据库备份通过完整性校验并限制保留份数', async () => {
  const store = new Store(process.env.OCTA_DATA_DIR);
  try {
    store.createUser({ username: 'backup-admin', displayName: '备份测试', passwordHash: 'unused', role: 'admin' });
    const first = await createDatabaseBackup(store, process.env.OCTA_DATA_DIR, 1);
    assert.ok(first.size > 0);
    const backup = new DatabaseSync(first.file, { readOnly: true });
    assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1);
    assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    backup.close();

    await createDatabaseBackup(store, process.env.OCTA_DATA_DIR, 1);
    const backups = listBackups(process.env.OCTA_DATA_DIR);
    assert.equal(backups.length, 1);
    assert.notEqual(backups[0].file, first.file);
    assert.equal(fs.existsSync(first.file), false);
  } finally {
    store.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
