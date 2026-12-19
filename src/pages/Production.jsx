import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Check, CheckSquare2, ChevronLeft, ChevronRight, CircleAlert, FolderOpen, Image as ImageIcon, Images, Layers3, LoaderCircle, ScanLine, Search, Settings2, Shirt, Sparkles, Square, X } from 'lucide-react';
import { api, formatBytes, formatNumber, localImageUrl } from '../api.js';
import { usePolling } from '../hooks.js';
import FolderPicker from '../components/FolderPicker.jsx';
import { EmptyState, Modal, Spinner, StatusBadge, Toggle } from '../components/UI.jsx';

const VIEW_CHIPS = ['正面', '背面', '左侧', '右侧', '顶部', '底部', '前侧 45°', '后侧 45°'];
const PAGE_SIZE = 24;

export default function Production({ user, config, onNavigate, toast, onActivity }) {
  const [folder, setFolder] = useState(() => localStorage.getItem(`octa:folder:${user.id}`) || '');
  const [recursive, setRecursive] = useState(false);
  const [files, setFiles] = useState([]);
  const [skippedFiles, setSkippedFiles] = useState([]);
  const [selected, setSelected] = useState(new Set());
  const [scanning, setScanning] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [stats, setStats] = useState(null);
  const [form, setForm] = useState({ model: 'qwen-image-3.0', size: '1024*1024', basePrompt: '', skipCompleted: true });

  useEffect(() => {
    if (config) setForm((current) => ({ ...current, model: config.model, size: config.size, basePrompt: config.basePrompt }));
  }, [config]);

  const loadStats = useCallback(async () => {
    try { setStats((await api('/dashboard')).stats); } catch { /* polling stays silent */ }
  }, []);
  usePolling(loadStats, 3500);

  async function scan(target = folder) {
    if (!target.trim()) return toast('请先选择或输入图片文件夹', 'error');
    setScanning(true);
    try {
      const result = await api('/fs/scan', { method: 'POST', body: { path: target, recursive } });
      setFolder(result.root);
      localStorage.setItem(`octa:folder:${user.id}`, result.root);
      setFiles(result.files);
      setSkippedFiles(result.skipped);
      setSelected(new Set());
      setPage(1);
      toast(`扫描完成：发现 ${result.files.length} 张原图${result.skipped.length ? `，跳过 ${result.skipped.length} 张超限图片` : ''}`);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setScanning(false);
    }
  }

  const filteredFiles = useMemo(() => files.filter((file) => {
    const matchesFilter = filter === 'all' || (filter === 'pending' ? file.status !== 'completed' : file.status === filter);
    return matchesFilter && file.name.toLowerCase().includes(search.toLowerCase());
  }), [files, filter, search]);
  const pageCount = Math.max(1, Math.ceil(filteredFiles.length / PAGE_SIZE));
  const visibleFiles = filteredFiles.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const pendingCount = files.filter((file) => file.status !== 'completed').length;
  const completedCount = files.length - pendingCount;
  const selectedCount = selected.size;
  const targetCount = selectedCount * 8;
  const selectedModel = config?.models.find((model) => model.id === form.model);
  const successRate = stats && stats.succeededTasks + stats.failedTasks > 0 ? Math.round((stats.succeededTasks / (stats.succeededTasks + stats.failedTasks)) * 100) : 100;

  function toggleFile(file) {
    if (file.status === 'completed') return;
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(file.path)) next.delete(file.path); else next.add(file.path);
      return next;
    });
  }

  function selectPending() {
    const pending = files.filter((file) => file.status !== 'completed').slice(0, 5000);
    setSelected(new Set(pending.map((file) => file.path)));
    if (pendingCount > 5000) toast('单个批次最多 5000 件，已选择前 5000 件', 'info');
  }

  async function startBatch() {
    setStarting(true);
    try {
      const items = files.filter((file) => selected.has(file.path)).map((file) => ({ path: file.path }));
      const result = await api('/batches', { method: 'POST', body: { items, config: form, skipCompleted: form.skipCompleted } });
      setConfirmOpen(false);
      if (!result.jobs.length) {
        toast(`没有需要生成的图片，已跳过 ${result.skipped.length} 件`, 'info');
        return;
      }
      toast(`已创建 ${result.jobs.length} 件服装、${result.jobs.length * 8} 张图片的生产任务`);
      onActivity();
      onNavigate('tasks');
    } catch (error) {
      toast(error.message, 'error');
      setConfirmOpen(false);
    } finally {
      setStarting(false);
    }
  }

  return <>
    <section className="stats-grid">
      <StatCard label="今日处理原图" value={stats?.todayJobs} unit="件" icon={Shirt} note="每件自动拆分 8 个视角" tone="green" />
      <StatCard label="今日已产出" value={stats?.todayOutputs} unit="张" icon={Images} note="结果已转存本地目录" tone="blue" />
      <StatCard label="当前队列" value={stats?.queuedTasks} unit="张" icon={Layers3} note={`${stats?.inflightTasks || 0} 个云端任务在途`} tone="amber" />
      <StatCard label="今日任务成功率" value={successRate} unit="%" icon={CheckSquare2} note={`${stats?.failedTasks || 0} 个视角需要处理`} tone="purple" />
    </section>

    <div className="production-layout">
      <section className="panel source-panel">
        <div className="panel-heading"><div><h2>选择原图</h2><p>支持 JPG、PNG、WEBP、BMP、TIFF，单张不超过 10MB</p></div>{files.length > 0 && <span className="count-pill">{formatNumber(files.length)} 张</span>}</div>
        <div className="folder-input-row">
          <div className="folder-input"><FolderOpen size={19} /><input value={folder} onChange={(event) => setFolder(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && scan()} placeholder="输入图片文件夹路径，例如 D:\\服装原图" /><button className="text-button" onClick={() => setPickerOpen(true)}>浏览</button></div>
          <button className="button secondary scan-button" onClick={() => scan()} disabled={scanning}>{scanning ? <LoaderCircle size={17} className="spin" /> : <ScanLine size={17} />}{scanning ? '扫描中' : '扫描图片'}</button>
        </div>
        <div className="folder-options"><Toggle checked={recursive} onChange={setRecursive} label="包含子文件夹" /><span>自动排除 *_8views 结果目录</span></div>
        {files.length > 0 && <div className="file-toolbar">
          <div className="segmented-control">{[['all', '全部'], ['pending', '待生成'], ['completed', '已完成']].map(([key, label]) => <button className={filter === key ? 'active' : ''} key={key} onClick={() => { setFilter(key); setPage(1); }}>{label}<span>{key === 'all' ? files.length : key === 'pending' ? pendingCount : completedCount}</span></button>)}</div>
          <label className="search-box"><Search size={16} /><input value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="搜索文件名" /></label>
          <button className="text-button" onClick={selectPending}><CheckSquare2 size={16} />全选待生成</button>
          {selectedCount > 0 && <button className="text-button muted" onClick={() => setSelected(new Set())}><X size={15} />清除选择</button>}
        </div>}
        {scanning ? <div className="scanning-state"><div className="scan-animation"><ScanLine size={32} /></div><h3>正在读取本地图片</h3><p>同时核对生成历史与已有八视角文件…</p></div> : files.length === 0 ? <EmptyState icon={Shirt} title="从一个文件夹开始" description="选择存放服装原图的本地文件夹，系统会自动识别处理记录并标记状态。" action={<button className="button secondary" onClick={() => setPickerOpen(true)}><FolderOpen size={17} />选择图片文件夹</button>} /> : filteredFiles.length === 0 ? <EmptyState icon={Search} title="没有匹配的图片" description="试试切换状态筛选或更换搜索关键词。" /> : <>
          <div className="source-grid">{visibleFiles.map((file) => <button className={`source-card ${selected.has(file.path) ? 'selected' : ''} ${file.status === 'completed' ? 'is-complete' : ''}`} key={file.path} onClick={() => toggleFile(file)}>
            <div className="source-image"><img src={localImageUrl(file.path)} alt={file.name} loading="lazy" /><span className={`source-checkbox ${selected.has(file.path) ? 'checked' : ''}`}>{selected.has(file.path) ? <Check size={14} /> : file.status !== 'completed' && <Square size={15} />}</span><StatusBadge status={file.status}>{file.status === 'completed' ? '已完成' : file.status === 'partial' ? `${file.existingViews.length}/8 已存在` : '未生成'}</StatusBadge></div>
            <div className="source-meta"><strong title={file.name}>{file.name}</strong><span>{formatBytes(file.size)}{file.status === 'completed' ? ' · 8/8' : ''}</span></div>
          </button>)}</div>
          <div className="pagination"><span>显示 {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, filteredFiles.length)}，共 {filteredFiles.length} 张</span><div><button className="icon-button" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}><ChevronLeft size={17} /></button><span>{page} / {pageCount}</span><button className="icon-button" disabled={page >= pageCount} onClick={() => setPage((value) => value + 1)}><ChevronRight size={17} /></button></div></div>
        </>}
        {skippedFiles.length > 0 && <div className="inline-warning"><CircleAlert size={16} />{skippedFiles.length} 张图片因超过 10MB 未加入列表</div>}
      </section>

      <aside className="production-aside">
        <section className="panel generation-panel">
          <div className="panel-heading compact"><div><h2>生成设置</h2><p>所有选中图片共用此配置</p></div><Settings2 size={19} /></div>
          <label className="field"><span>图像模型</span><select value={form.model} onChange={(event) => setForm((current) => ({ ...current, model: event.target.value }))}>{config?.models.map((model) => <option value={model.id} key={model.id}>{model.name}</option>)}</select><small>{selectedModel?.note || '由管理员配置的自定义模型'}</small></label>
          <label className="field"><span>输出尺寸</span><select value={form.size} onChange={(event) => setForm((current) => ({ ...current, size: event.target.value }))}><option value="1024*1024">1024 × 1024 · 方形</option><option value="1024*1536">1024 × 1536 · 竖版</option><option value="1536*1024">1536 × 1024 · 横版</option><option value="1280*1280">1280 × 1280 · 高清方形</option></select></label>
          <button className="prompt-editor-button" onClick={() => setPromptOpen(true)}><Sparkles size={17} /><span><strong>服装提示词</strong><small>统一风格与八视角约束</small></span><ChevronRight size={16} /></button>
          <Toggle checked={form.skipCompleted} onChange={(value) => setForm((current) => ({ ...current, skipCompleted: value }))} label="跳过历史已完成" description="本地结果齐全时始终跳过" />
          <div className="view-set"><div><span>标准八视角</span><small>固定 8 张 / 件</small></div><div className="view-chip-grid">{VIEW_CHIPS.map((view, index) => <span key={view}><i>{index + 1}</i>{view}</span>)}</div></div>
        </section>
        <section className="batch-summary-card">
          <span className="eyebrow light">BATCH ESTIMATE</span><div className="batch-equation"><strong>{formatNumber(selectedCount)}</strong><span>件原图</span><b>×</b><strong>8</strong><span>视角</span></div><div className="batch-total"><span>本次目标产出</span><strong>{formatNumber(targetCount)} <small>张</small></strong></div><button className="button accent full" disabled={!selectedCount || starting} onClick={() => setConfirmOpen(true)}>{starting ? <Spinner label="正在创建" /> : <><Sparkles size={18} />开始批量生成<ArrowRight size={18} /></>}</button><p>{selectedCount ? '提交前会再次核对历史与本地结果' : '请先勾选需要生成的服装原图'}</p>
        </section>
        {config?.submitRpm && <div className="capacity-note"><span>当前全局限速 <strong>{config.submitRpm} 任务/分钟</strong></span><small>理论提交能力约 {formatNumber(Math.floor(config.submitRpm * 60 * 24 / 8))} 件原图/天；实际速度还受模型耗时与在途额度影响。</small></div>}
      </aside>
    </div>

    {pickerOpen && <FolderPicker initialPath={folder} onClose={() => setPickerOpen(false)} onSelect={(value) => { setFolder(value); setPickerOpen(false); scan(value); }} />}
    {promptOpen && <Modal title="服装生成提示词" subtitle="每件服装会在此基础上自动追加对应视角指令。" onClose={() => setPromptOpen(false)} wide><div className="modal-body"><label className="field"><span>统一产品与摄影要求</span><textarea className="prompt-textarea" rows={10} value={form.basePrompt} onChange={(event) => setForm((current) => ({ ...current, basePrompt: event.target.value }))} /></label><div className="prompt-note"><Sparkles size={17} /><span>建议明确“不换款、不改色、不加配饰、无模特、无拼图”。单图无法真实还原的不可见结构，只能由模型合理推测，入库前请人工复核。</span></div></div><footer className="modal-footer"><span /><div><button className="button ghost" onClick={() => setForm((current) => ({ ...current, basePrompt: config.basePrompt }))}>恢复默认</button><button className="button primary" onClick={() => setPromptOpen(false)}>使用此提示词</button></div></footer></Modal>}
    {confirmOpen && <Modal title="确认创建生产批次" subtitle="真实模型模式将按实际产出产生百炼费用。" onClose={() => !starting && setConfirmOpen(false)}><div className="modal-body confirm-batch"><div className="confirm-number"><strong>{formatNumber(targetCount)}</strong><span>张目标图片</span></div><dl><div><dt>服装原图</dt><dd>{selectedCount} 件</dd></div><div><dt>生成模型</dt><dd>{form.model}</dd></div><div><dt>输出规格</dt><dd>{form.size.replace('*', ' × ')}</dd></div><div><dt>保存方式</dt><dd>每件独立 _8views 文件夹</dd></div></dl><div className="inline-warning"><CircleAlert size={17} />任务提交后持续运行，即使关闭网页也不会中断。</div></div><footer className="modal-footer"><button className="button ghost" disabled={starting} onClick={() => setConfirmOpen(false)}>再检查一下</button><button className="button primary" disabled={starting} onClick={startBatch}>{starting ? <Spinner label="正在写入队列" /> : <><ImageIcon size={17} />确认生成 {formatNumber(targetCount)} 张</>}</button></footer></Modal>}
  </>;
}

function StatCard({ label, value, unit, icon: Icon, note, tone }) {
  return <div className={`stat-card ${tone}`}><div className="stat-card-top"><span>{label}</span><div><Icon size={20} /></div></div><strong>{value === undefined ? '—' : formatNumber(value)}<small>{unit}</small></strong><p>{note}</p></div>;
}
