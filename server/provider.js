import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { mimeFor } from './files.js';

export class ProviderError extends Error {
  constructor(message, { status = 0, code = '', retryable = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

async function responseJson(response) {
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text.slice(0, 500) };
  }
  if (!response.ok || data.code) {
    const apiError = data.error || data;
    throw new ProviderError(apiError.message || `百炼请求失败 (${response.status})`, {
      status: response.status,
      code: apiError.code || '',
      retryable: response.status === 429 || response.status >= 500 || ['Throttling', 'InternalError'].some((code) => String(apiError.code).includes(code)),
    });
  }
  return data;
}

export class DashScopeProvider {
  constructor(store) {
    this.store = store;
    this.imageCache = new Map();
  }

  config() {
    const settings = this.store.getSettings();
    const apiKey = String(process.env.DASHSCOPE_API_KEY || '').trim();
    if (!apiKey) throw new ProviderError('请在服务环境中设置 DASHSCOPE_API_KEY，然后重启服务', { code: 'MissingApiKey' });
    return { ...settings, apiKey, baseUrl: settings.baseUrl.replace(/\/$/, '') };
  }

  async imageData(sourcePath) {
    const stat = await fsp.stat(sourcePath);
    const cached = this.imageCache.get(sourcePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      this.imageCache.delete(sourcePath);
      this.imageCache.set(sourcePath, cached);
      return cached.data;
    }
    const buffer = await fsp.readFile(sourcePath);
    const data = `data:${mimeFor(sourcePath)};base64,${buffer.toString('base64')}`;
    this.imageCache.set(sourcePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    while (this.imageCache.size > 12) this.imageCache.delete(this.imageCache.keys().next().value);
    return data;
  }

  async submit(task) {
    const config = this.config();
    const options = JSON.parse(task.options_json || '{}');
    const parameters = {
      n: 1,
      size: task.size,
      prompt_extend: options.promptExtend !== false,
      watermark: Boolean(options.watermark),
      response_format: 'url',
    };
    if (task.model.startsWith('qwen-image-3.0')) {
      parameters.negative_prompt = options.negativePrompt || '';
      parameters.enable_thinking = Boolean(options.enableThinking);
    }
    let response;
    try {
      response = await fetch(`${config.baseUrl}/api/v1/services/aigc/image-generation/generation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify({
          model: task.model,
          input: {
            messages: [{ role: 'user', content: [{ image: await this.imageData(task.source_path) }, { text: task.prompt }] }],
          },
          parameters,
        }),
        signal: AbortSignal.timeout(60000),
      });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(`提交结果不确定，为避免重复计费已停止自动重试: ${error.message}`, { retryable: false });
    }
    let data;
    try {
      data = await responseJson(response);
    } catch (error) {
      if (error.status >= 500) {
        error.retryable = false;
        error.message = `提交结果不确定，请人工复核后重试: ${error.message}`;
      }
      throw error;
    }
    const remoteTaskId = data.output?.task_id;
    if (!remoteTaskId) throw new ProviderError('百炼响应中缺少 task_id，提交结果不确定，请人工复核', { retryable: false });
    return { remoteTaskId, requestId: data.request_id || response.headers.get('x-request-id') };
  }

  async poll(task) {
    const config = this.config();
    let response;
    try {
      response = await fetch(`${config.baseUrl}/api/v1/tasks/${encodeURIComponent(task.remote_task_id)}`, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      throw new ProviderError(`查询任务网络异常: ${error.message}`, { retryable: true });
    }
    const data = await responseJson(response);
    const output = data.output || {};
    const contents = output.choices?.flatMap((choice) => choice.message?.content || []) || [];
    return {
      status: output.task_status || 'UNKNOWN',
      url: contents.find((item) => item.image)?.image,
      requestId: data.request_id || response.headers.get('x-request-id'),
      code: output.code || data.code,
      error: output.message || data.message,
    };
  }

  async download(task, url) {
    if (!url) throw new ProviderError('任务成功但未返回图片地址', { retryable: true });
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    } catch (error) {
      throw new ProviderError(`下载结果网络异常: ${error.message}`, { retryable: true });
    }
    if (!response.ok) throw new ProviderError(`下载结果失败 (${response.status})`, { status: response.status, retryable: response.status >= 500 });
    if (Number(response.headers.get('content-length')) > 50 * 1024 * 1024) throw new ProviderError('下载结果超过 50MB 安全上限', { retryable: false });
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > 50 * 1024 * 1024) throw new ProviderError('下载结果为空或超过 50MB 安全上限', { retryable: false });
    return buffer;
  }
}

export class MockProvider {
  constructor() {
    this.tasks = new Map();
  }

  async submit(task) {
    const remoteTaskId = `mock-${crypto.randomUUID()}`;
    this.tasks.set(remoteTaskId, {
      sourcePath: task.source_path,
      readyAt: Date.now() + 1200 + Math.random() * 1200,
    });
    return { remoteTaskId, requestId: `mock-request-${Date.now()}` };
  }

  async poll(task) {
    const local = this.tasks.get(task.remote_task_id);
    if (!local) return { status: 'FAILED', error: '演示任务不存在', code: 'NotFound' };
    if (Date.now() < local.readyAt) return { status: 'RUNNING', requestId: 'mock-poll' };
    return { status: 'SUCCEEDED', url: `mock://${task.remote_task_id}`, requestId: 'mock-result' };
  }

  async download(task) {
    const local = this.tasks.get(task.remote_task_id);
    if (!local) throw new ProviderError('演示图片不存在');
    const extension = path.extname(local.sourcePath);
    if (extension.toLowerCase() === '.png') return fsp.readFile(local.sourcePath);
    return fsp.readFile(local.sourcePath);
  }
}
