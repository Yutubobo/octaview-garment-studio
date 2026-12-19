import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const BACKUP_PATTERN = /^octaview-.+\.db$/;

export function listBackups(dataDir) {
  const directory = path.join(dataDir, 'backups');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && BACKUP_PATTERN.test(entry.name))
    .map((entry) => {
      const stat = fs.statSync(path.join(directory, entry.name));
      return { file: path.join(directory, entry.name), size: stat.size, createdAt: stat.mtimeMs };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function createDatabaseBackup(store, dataDir, retain = 7) {
  const directory = path.join(dataDir, 'backups');
  await fsp.mkdir(directory, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const temporary = path.join(directory, `octaview-${stamp}-${crypto.randomUUID()}.partial`);
  const destination = temporary.replace(/\.partial$/, '.db');
  let backup;
  try {
    store.db.prepare('VACUUM INTO ?').run(temporary);
    backup = new DatabaseSync(temporary, { readOnly: true });
    const integrity = backup.prepare('PRAGMA integrity_check').get();
    if (integrity.integrity_check !== 'ok') throw new Error('备份数据库完整性校验失败');
    backup.close();
    backup = null;
    await fsp.rename(temporary, destination);
    for (const old of listBackups(dataDir).slice(retain)) await fsp.rm(old.file, { force: true });
    return listBackups(dataDir).find((item) => item.file === destination);
  } catch (error) {
    if (backup) backup.close();
    await fsp.rm(temporary, { force: true });
    throw error;
  }
}

export async function createDailyBackup(store, dataDir) {
  const latest = listBackups(dataDir)[0];
  if (latest && Date.now() - latest.createdAt < 24 * 60 * 60 * 1000) return null;
  return createDatabaseBackup(store, dataDir);
}
