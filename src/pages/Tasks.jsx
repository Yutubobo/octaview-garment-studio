import { useCallback, useState } from 'react';
import { Pause, Play, Radio, X } from 'lucide-react';
import { api, formatTime } from '../api.js';
import { usePolling } from '../hooks.js';
import JobsBoard from '../components/JobsBoard.jsx';
import { ProgressBar } from '../components/UI.jsx';

export default function Tasks({ user, config, toast, onConfig, activityKey }) {
  const [batches, setBatches] = useState([]);
  const [batchId, setBatchId] = useState('');
  const [paused, setPaused] = useState(Boolean(config?.queuePaused));

  const load = useCallback(async () => {
    try {
      const result = await api('/batches');
      setBatches(result.batches);
    } catch { /* jobs board reports API failures */ }
  }, []);
  usePolling(load, 3000);

  async function toggleQueue() {
    try {
      const result = await api('/queue/toggle', { method: 'POST' });
      setPaused(result.queuePaused);
      onConfig();
      toast(result.queuePaused ? '已暂停新任务提交；在途任务仍会继续下载归档' : '队列已恢复提交');
    } catch (error) { toast(error.message, 'error'); }
  }

  return <>
    <section className="queue-banner"><div className={`queue-pulse ${paused ? 'paused' : ''}`}><Radio size={20} /></div><div><strong>{paused ? '新任务提交已暂停' : '生产调度器运行中'}</strong><p>提交限速与云端在途任务分开控制，暂停不会中断在途结果保存。</p></div><div className="queue-metrics"><span><small>提交限速</small><strong>{config?.submitRpm || '—'} / 分钟</strong></span><span><small>最大在途</small><strong>{config?.maxInflight || '—'} 个</strong></span></div>{user.role === 'admin' && <button className={`button ${paused ? 'primary' : 'secondary'} small`} onClick={toggleQueue}>{paused ? <Play size={16} /> : <Pause size={16} />}{paused ? '恢复队列' : '暂停新任务'}</button>}</section>
    {batches.length > 0 && <section className="panel batch-panel"><div className="panel-heading compact"><div><h2>最近生产批次</h2><p>点击批次可筛选其包含的服装任务</p></div>{batchId && <button className="text-button" onClick={() => setBatchId('')}><X size={15} />清除筛选</button>}</div><div className="batch-list">{batches.slice(0, 5).map((batch) => <button className={`batch-row ${batchId === batch.id ? 'selected' : ''}`} key={batch.id} onClick={() => setBatchId(batch.id === batchId ? '' : batch.id)}><div className="batch-row-title"><strong>{batch.name}</strong><span>{formatTime(batch.created_at)} · {batch.display_name}</span></div><div className="batch-row-progress"><span><strong>{batch.succeeded_tasks || 0}</strong> / {batch.task_count} 张</span><ProgressBar value={batch.succeeded_tasks || 0} total={batch.task_count} /></div><div className="batch-row-count"><strong>{batch.succeeded_jobs || 0}/{batch.job_count}</strong><span>件已归档</span></div></button>)}</div></section>}
    <JobsBoard mode="active" toast={toast} refreshKey={activityKey} batchId={batchId} onClearBatch={() => setBatchId('')} />
  </>;
}
