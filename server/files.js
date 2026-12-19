import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { VIEWS } from './views.js';
import { STAGING_DIR, DATA_DIR } from './config.js';

export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff', '.gif']);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_RESULT_BYTES = 50 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_CRITICAL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
const ADAM7_PASSES = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];
const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});
const validationCache = new Map();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function validPng(buffer) {
  try {
    if (buffer.length < 45 || buffer.length > MAX_RESULT_BYTES || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = -1;
    let interlace = 0;
    let seenPalette = false;
    let seenIdat = false;
    let idatEnded = false;
    const idat = [];
    while (offset + 12 <= buffer.length) {
      const length = buffer.readUInt32BE(offset);
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > buffer.length) return false;
      const type = buffer.toString('ascii', offset + 4, dataStart);
      if (!/^[A-Za-z]{4}$/.test(type) || type[2] !== type[2].toUpperCase()) return false;
      if (type[0] === type[0].toUpperCase() && !PNG_CRITICAL_CHUNKS.has(type)) return false;
      if (crc32(buffer.subarray(offset + 4, dataEnd)) !== buffer.readUInt32BE(dataEnd)) return false;
      if (offset === 8 && (type !== 'IHDR' || length !== 13)) return false;
      if (seenIdat && type !== 'IDAT' && type !== 'IEND') idatEnded = true;
      if (type === 'IHDR') {
        if (offset !== 8) return false;
        width = buffer.readUInt32BE(dataStart);
        height = buffer.readUInt32BE(dataStart + 4);
        bitDepth = buffer[dataStart + 8];
        colorType = buffer[dataStart + 9];
        interlace = buffer[dataStart + 12];
        const allowedDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[colorType];
        if (!width || !height || width > 8192 || height > 8192 || !allowedDepths?.includes(bitDepth) || buffer[dataStart + 10] !== 0 || buffer[dataStart + 11] !== 0 || interlace > 1) return false;
      } else if (type === 'PLTE') {
        if (seenPalette || seenIdat || ![2, 3, 6].includes(colorType) || !length || length % 3 !== 0 || length > 768 || (colorType === 3 && length > 3 * 2 ** bitDepth)) return false;
        seenPalette = true;
      } else if (type === 'IDAT') {
        if (idatEnded || (colorType === 3 && !seenPalette)) return false;
        seenIdat = true;
        if (length) idat.push(buffer.subarray(dataStart, dataEnd));
      } else if (type === 'IEND') {
        if (length !== 0 || dataEnd + 4 !== buffer.length || !idat.length || (colorType === 3 && !seenPalette)) return false;
        const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
        const scanlines = [];
        let expected = 0;
        for (const [startX, startY, stepX, stepY] of interlace === 0 ? [[0, 0, 1, 1]] : ADAM7_PASSES) {
          const passWidth = width > startX ? Math.ceil((width - startX) / stepX) : 0;
          const passHeight = height > startY ? Math.ceil((height - startY) / stepY) : 0;
          if (!passWidth || !passHeight) continue;
          const stride = Math.ceil(passWidth * channels * bitDepth / 8) + 1;
          scanlines.push({ stride, rows: passHeight });
          expected += stride * passHeight;
        }
        if (expected > 128 * 1024 * 1024) return false;
        const decoded = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
        if (decoded.length !== expected) return false;
        let decodedOffset = 0;
        for (const { stride, rows } of scanlines) {
          for (let row = 0; row < rows; row += 1) {
            if (decoded[decodedOffset] > 4) return false;
            decodedOffset += stride;
          }
        }
        return true;
      }
      offset = dataEnd + 4;
    }
    return false;
  } catch {
    return false;
  }
}

export function validateResultImage(buffer) {
  if (validPng(buffer)) return;
  const error = new Error('模型返回的不是完整 PNG 图片，已拒绝写入结果目录');
  error.retryable = false;
  throw error;
}

export function isValidResultFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    const cached = validationCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.valid;
    const valid = validPng(fs.readFileSync(filePath));
    validationCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, valid });
    while (validationCache.size > 20000) validationCache.delete(validationCache.keys().next().value);
    return valid;
  } catch {
    return false;
  }
}

export async function diskUsage(targetPath = DATA_DIR) {
  let existing = path.resolve(targetPath);
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const stats = await fsp.statfs(existing);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  return { freeBytes, totalBytes, freeGb: freeBytes / 1024 ** 3, totalGb: totalBytes / 1024 ** 3 };
}

export function outputDirectoryFor(sourcePath) {
  const parsed = path.parse(sourcePath);
  return path.join(parsed.dir, `${parsed.name}_8views`);
}

export function outputFileFor(sourcePath, view) {
  return path.join(outputDirectoryFor(sourcePath), view.filename);
}

export function inspectOutput(sourcePath) {
  const outputDir = outputDirectoryFor(sourcePath);
  const existing = VIEWS.filter((view) => isValidResultFile(path.join(outputDir, view.filename)));
  return {
    outputDir,
    existingViews: existing.map((view) => view.key),
    complete: existing.length === VIEWS.length,
    partial: existing.length > 0 && existing.length < VIEWS.length,
  };
}

export async function scanDirectory(rootPath, recursive, store) {
  const root = path.resolve(rootPath);
  const stat = await fsp.stat(root);
  if (!stat.isDirectory()) throw new Error('所选路径不是文件夹');
  const files = [];
  const skipped = [];

  async function walk(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (recursive && !entry.name.endsWith('_8views') && !['node_modules', 'staging'].includes(entry.name)) await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(extension)) continue;
      const fileStat = await fsp.stat(absolute);
      if (fileStat.size > MAX_IMAGE_BYTES) {
        skipped.push({ path: absolute, name: entry.name, reason: '超过模型限制的 10MB' });
        continue;
      }
      const output = inspectOutput(absolute);
      const history = store.findSuccessfulSource(absolute);
      files.push({
        path: absolute,
        name: entry.name,
        size: fileStat.size,
        mtime: fileStat.mtimeMs,
        outputDir: output.outputDir,
        existingViews: output.existingViews,
        status: output.complete || history ? 'completed' : output.partial ? 'partial' : 'pending',
        historyAt: history?.completed_at || null,
      });
      if (files.length >= 20000) return;
    }
  }

  await walk(root);
  return { root, files, skipped, truncated: files.length >= 20000 };
}

export async function listDirectory(requestedPath) {
  const roots = [];
  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (fs.existsSync(drive)) roots.push({ name: drive, path: drive, type: 'drive' });
    }
  } else {
    roots.push({ name: '根目录', path: '/', type: 'drive' });
  }
  const quickPaths = [os.homedir(), path.join(os.homedir(), 'Desktop'), path.join(os.homedir(), 'Downloads')]
    .filter((item, index, array) => fs.existsSync(item) && array.indexOf(item) === index)
    .map((item) => ({ name: path.basename(item) || item, path: item, type: 'quick' }));
  const current = path.resolve(requestedPath || os.homedir());
  const stat = await fsp.stat(current);
  if (!stat.isDirectory()) throw new Error('路径不是文件夹');
  const entries = await fsp.readdir(current, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.isSymbolicLink())
    .map((entry) => ({ name: entry.name, path: path.join(current, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const parent = path.dirname(current);
  return {
    current,
    parent: parent === current ? null : parent,
    directories,
    roots,
    quickPaths,
    imageCount: entries.filter((entry) => entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())).length,
  };
}

export function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function validateSource(filePath) {
  const absolute = path.resolve(filePath);
  if (!IMAGE_EXTENSIONS.has(path.extname(absolute).toLowerCase())) throw new Error(`${path.basename(absolute)} 不是支持的图片格式`);
  const stat = await fsp.stat(absolute);
  if (!stat.isFile()) throw new Error(`${path.basename(absolute)} 不是文件`);
  if (stat.size > MAX_IMAGE_BYTES) throw new Error(`${path.basename(absolute)} 超过 10MB`);
  return { absolute, stat };
}

export async function saveTaskImage(job, task, buffer) {
  validateResultImage(buffer);
  const view = VIEWS.find((item) => item.key === task.view_key);
  const stageDir = path.join(STAGING_DIR, job.id);
  await fsp.mkdir(stageDir, { recursive: true });
  const tempPath = path.join(stageDir, view.filename);
  const writingPath = `${tempPath}.${crypto.randomUUID()}.part`;
  try {
    await fsp.writeFile(writingPath, buffer, { flag: 'wx' });
    await fsp.rename(writingPath, tempPath);
  } finally {
    await fsp.rm(writingPath, { force: true });
  }
  return { tempPath, outputPath: path.join(job.output_dir, view.filename) };
}

export async function finalizeJobFiles(job, tasks) {
  await fsp.mkdir(job.output_dir, { recursive: true });
  for (const task of tasks) {
    const tempValid = Boolean(task.temp_path && isValidResultFile(task.temp_path));
    const outputValid = Boolean(task.output_path && isValidResultFile(task.output_path));
    if (!tempValid && !outputValid) throw new Error(`${task.view_label} 缺少完整暂存图片`);
    if (tempValid) {
      const partialOutput = path.join(job.output_dir, `.${path.basename(task.output_path)}.${job.id}.part`);
      await fsp.rm(partialOutput, { force: true });
      try {
        try {
          await fsp.rename(task.temp_path, task.output_path);
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          await fsp.copyFile(task.temp_path, partialOutput, fs.constants.COPYFILE_EXCL);
          if (!isValidResultFile(partialOutput)) throw new Error(`${task.view_label} 跨盘归档校验失败`);
          await fsp.rename(partialOutput, task.output_path);
          await fsp.rm(task.temp_path, { force: true });
        }
      } finally {
        await fsp.rm(partialOutput, { force: true });
      }
    }
  }
  const manifest = {
    source: job.source_path,
    sourceSha256: job.source_hash,
    model: job.model,
    size: job.size,
    completedAt: new Date().toISOString(),
    views: tasks.map((task) => ({ view: task.view_key, label: task.view_label, file: path.basename(task.output_path), requestId: task.request_id })),
  };
  const manifestPath = path.join(job.output_dir, 'manifest.json');
  const manifestTemp = `${manifestPath}.${crypto.randomUUID()}.part`;
  try {
    await fsp.writeFile(manifestTemp, JSON.stringify(manifest, null, 2), { flag: 'wx' });
    await fsp.rename(manifestTemp, manifestPath);
  } finally {
    await fsp.rm(manifestTemp, { force: true });
  }
  await fsp.rm(path.join(STAGING_DIR, job.id), { recursive: true, force: true });
}

export function isPathInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function mimeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
    '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.gif': 'image/gif',
  }[extension] || 'application/octet-stream';
}
