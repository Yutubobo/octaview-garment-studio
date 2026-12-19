import { useState } from 'react';
import { Check, Clipboard, ExternalLink, ImageOff, RefreshCw } from 'lucide-react';
import { api, formatTime, STATUS_LABELS } from '../api.js';
import { usePolling } from '../hooks.js';
import { Modal, ProgressBar, Spinner, StatusBadge } from './UI.jsx';

export default function JobDrawer({ job: initialJob, onClose, onUpdated, toast }) {
  const [job, setJob] = useState(initialJob);
  const [retrying, setRetrying] = useState(false);
  const [copied, setCopied] = useState(false);
  usePolling(async () => {
    try {
      const result = await api(`/jobs/${job.id}`);
      setJob(result.job);
    } catch { /* the table continues reporting connection failures */ }
  }, 2000, ['queued', 'running'].includes(job.status));

  async function refresh() {
    const result = await api(`/jobs/${job.id}`);
    setJob(result.job);
    onUpdated?.();
  }

  async function retry() {
    setRetrying(true);
    try {
      await api(`/jobs/${job.id}/retry`, { method: 'POST' });
      toast('已重新加入队列，仅处理未完成视角');
      await refresh();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setRetrying(false);
    }
  }

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(job.outputDir);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast('浏览器未允许复制，请手动选择输出路径', 'info');
    }
  }

  return <Modal title={job.sourceName} subtitle={`${job.displayName || '当前账号'} · ${job.model} · 创建于 ${formatTime(job.createdAt)}`} onClose={onClose} wide className="job-modal">
    <div className="job-detail-summary">
      <div className="job-source-preview"><img src={`/api/media/source/${job.id}`} alt={job.sourceName} /></div>
      <div className="job-detail-info"><div><StatusBadge status={job.status}>{STATUS_LABELS[job.status]}</StatusBadge><strong>{job.succeededTasks} / 8 张已完成</strong></div><ProgressBar value={job.succeededTasks} total={8} /><label>输出目录</label><button className="output-path" onClick={copyPath} title="点击复制"><span>{job.outputDir}</span>{copied ? <Check size={16} /> : <Clipboard size={16} />}</button>{job.error && <p className="job-error">{job.error}</p>}</div>
    </div>
    <div className="result-grid">{job.tasks.map((task) => <div className={`result-card ${task.status}`} key={task.id}>
      <div className="result-image">{task.hasImage ? <img src={`/api/media/task/${task.id}`} alt={task.viewLabel} /> : <div>{['submitting', 'submitted', 'running', 'polling', 'downloading'].includes(task.status) ? <Spinner label="生成中" /> : <ImageOff size={23} />}</div>}<span className="result-index">{String(job.tasks.indexOf(task) + 1).padStart(2, '0')}</span></div>
      <div><strong>{task.viewLabel}</strong><StatusBadge status={task.status}>{STATUS_LABELS[task.status]}</StatusBadge></div>
      {task.error && <p title={task.error}>{task.error}</p>}
    </div>)}</div>
    <footer className="modal-footer"><span className="muted">结果链接会在生成后立即转存本地，不依赖百炼临时链接。</span><div><button className="button ghost" onClick={refresh}><ExternalLink size={16} />刷新状态</button>{job.status === 'failed' && <button className="button primary" disabled={retrying} onClick={retry}><RefreshCw size={16} className={retrying ? 'spin' : ''} />{retrying ? '正在重试' : '重试未完成视角'}</button>}</div></footer>
  </Modal>;
}
