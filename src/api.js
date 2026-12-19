export async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json', ...options.headers } : options.headers,
    ...options,
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/auth/login')) window.dispatchEvent(new Event('octa:unauthorized'));
    throw new Error(data?.error || `请求失败 (${response.status})`);
  }
  return data;
}

export function formatNumber(value) {
  return new Intl.NumberFormat('zh-CN').format(value || 0);
}

export function formatBytes(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatTime(timestamp, withDate = true) {
  if (!timestamp) return '—';
  return new Date(timestamp).toLocaleString('zh-CN', withDate
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
    : { hour: '2-digit', minute: '2-digit' });
}

export const STATUS_LABELS = {
  queued: '等待中', submitting: '提交中', submitted: '云端排队', running: '生成中',
  polling: '查询中', downloading: '保存中', succeeded: '已完成', failed: '失败',
  pending: '未生成', partial: '部分完成', completed: '已完成',
};

export function localImageUrl(path) {
  return `/api/media/local?path=${encodeURIComponent(path)}`;
}
