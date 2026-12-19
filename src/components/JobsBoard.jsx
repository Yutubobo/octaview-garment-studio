import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, ClipboardList, Download, Eye, Search } from 'lucide-react';
import { api, formatTime, STATUS_LABELS } from '../api.js';
import { usePolling } from '../hooks.js';
import JobDrawer from './JobDrawer.jsx';
import { EmptyState, ProgressBar, StatusBadge } from './UI.jsx';

export default function JobsBoard({ mode = 'active', toast, refreshKey = 0, batchId = '', onClearBatch }) {
  const [data, setData] = useState({ jobs: [], total: 0, page: 1, pageSize: 30 });
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(mode === 'history' ? '' : 'active');
  const [selectedJob, setSelectedJob] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: '30', status, search, batchId });
      const result = await api(`/jobs?${params}`);
      setData(result);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setLoading(false);
    }
  }, [page, status, search, batchId, toast]);
  useEffect(() => { load(); }, [load, refreshKey]);
  usePolling(load, mode === 'history' ? 6000 : 2500, true);

  const pageCount = Math.max(1, Math.ceil(data.total / data.pageSize));
  return <>
    <section className="panel jobs-panel">
      <div className="jobs-toolbar"><div className="segmented-control">{(mode === 'history' ? [['', '全部记录'], ['succeeded', '已完成'], ['failed', '有失败']] : [['active', '进行中'], ['', '全部任务'], ['failed', '失败任务']]).map(([key, label]) => <button key={key} className={status === key ? 'active' : ''} onClick={() => { setStatus(key); setPage(1); }}>{label}</button>)}</div><div className="jobs-toolbar-actions">{batchId && <button className="filter-chip" onClick={onClearBatch}>批次筛选 ×</button>}<label className="search-box"><Search size={16} /><input value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="搜索原图、目录或账号" /></label>{mode === 'history' && <a className="button secondary small" href="/api/export/history.csv"><Download size={16} />导出 CSV</a>}</div></div>
      {loading && !data.jobs.length ? <div className="table-loading">正在读取任务记录…</div> : data.jobs.length === 0 ? <EmptyState icon={ClipboardList} title={mode === 'history' ? '还没有生成记录' : '当前没有任务'} description={mode === 'history' ? '完成的服装八视角任务会保留在这里。' : '前往生产台选择原图并创建第一个批次。'} /> : <div className="jobs-table-wrap"><table className="jobs-table"><thead><tr><th>服装原图</th><th>状态</th><th>八视角进度</th><th>模型 / 账号</th><th>创建时间</th><th /></tr></thead><tbody>{data.jobs.map((job) => <tr key={job.id}>
        <td><div className="job-name-cell"><img src={`/api/media/source/${job.id}`} alt="" loading="lazy" /><div><strong title={job.sourceName}>{job.sourceName}</strong><span title={job.outputDir}>{job.outputDir}</span></div></div></td>
        <td><StatusBadge status={job.status}>{STATUS_LABELS[job.status]}</StatusBadge>{job.error && <span className="table-error" title={job.error}>{job.error}</span>}</td>
        <td><div className="view-progress"><div>{job.tasks.map((task) => <i key={task.id} className={task.status} title={`${task.viewLabel}：${STATUS_LABELS[task.status]}`} />)}</div><span><strong>{job.succeededTasks}</strong> / 8 张</span><ProgressBar value={job.succeededTasks} total={8} /></div></td>
        <td><div className="model-account"><strong>{job.model}</strong><span>{job.displayName || '当前账号'}</span></div></td>
        <td><span className="table-time">{formatTime(job.createdAt)}</span></td>
        <td><button className="icon-button" title="查看八视角" onClick={() => setSelectedJob(job)}><Eye size={18} /></button></td>
      </tr>)}</tbody></table></div>}
      <div className="pagination table-pagination"><span>共 {data.total} 件服装</span><div><button className="icon-button" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}><ChevronLeft size={17} /></button><span>{page} / {pageCount}</span><button className="icon-button" disabled={page >= pageCount} onClick={() => setPage((value) => value + 1)}><ChevronRight size={17} /></button></div></div>
    </section>
    {selectedJob && <JobDrawer job={selectedJob} onClose={() => setSelectedJob(null)} onUpdated={load} toast={toast} />}
    <span className="hidden-refresh-key">{refreshKey}</span>
  </>;
}

