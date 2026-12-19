import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, CircleAlert, CloudCog, Database, Gauge, Save, ShieldCheck, Sparkles, Zap } from 'lucide-react';
import { api, formatNumber } from '../api.js';
import { Toggle } from '../components/UI.jsx';

export default function Settings({ toast, onConfig }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [backup, setBackup] = useState(null);
  const [dailyGoal, setDailyGoal] = useState(4000);
  const [workHours, setWorkHours] = useState(24);

  const load = useCallback(async () => {
    try {
      const result = await api('/settings');
      setData(result);
      setForm(result.settings);
      setBackup(result.backups?.[0] || null);
    } catch (error) { toast(error.message, 'error'); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);

  const models = [
    { id: 'qwen-image-3.0', title: '千问 Image 3.0', note: '质量与速度均衡', rpm: 20, badge: '当前测试' },
    { id: 'qwen-image-3.0-pro', title: '千问 Image 3.0 Pro', note: '复杂细节与更高画质', rpm: 5, badge: '高画质' },
    { id: 'qwen-image-2.1-pro', title: '千问 Image 2.1 Pro', note: '支持更多参考图片', rpm: 20, badge: '多图参考' },
    { id: 'qwen-image-2.1-turbo', title: '千问 Image 2.1 Turbo', note: '默认提交额度更高', rpm: 120, badge: '高吞吐' },
  ];
  const requiredRpm = useMemo(() => Math.ceil((Number(dailyGoal || 0) * 8) / (Number(workHours || 1) * 60)), [dailyGoal, workHours]);
  const meetsGoal = Number(form?.submitRpm || 0) >= requiredRpm && Number(form?.maxInflight || 0) >= 10;

  function update(key, value) { setForm((current) => ({ ...current, [key]: value })); }

  async function save() {
    setSaving(true);
    try {
      const result = await api('/settings', { method: 'PUT', body: form });
      toast(result.message);
      await load();
      onConfig();
    } catch (error) { toast(error.message, 'error'); } finally { setSaving(false); }
  }

  async function createBackup() {
    setBackingUp(true);
    try {
      const result = await api('/maintenance/backup', { method: 'POST', body: {} });
      setBackup(result.backup);
      toast('数据库备份已创建并通过完整性校验');
    } catch (error) { toast(error.message, 'error'); } finally { setBackingUp(false); }
  }

  if (!form || !data) return <div className="page-loading">正在读取模型配置…</div>;
  return <div className="settings-layout">
    <div className="settings-main">
      <section className="panel settings-section"><div className="settings-title"><span><CloudCog size={21} /></span><div><h2>百炼连接</h2><p>主账号统一配置，所有同行子账号共享此连接</p></div><span className={`configured-pill ${data.hasApiKey || data.mockMode ? '' : 'missing'}`}>{data.hasApiKey || data.mockMode ? <Check size={14} /> : <CircleAlert size={14} />}{data.mockMode ? '演示模式无需密钥' : data.hasApiKey ? '环境变量已配置' : '环境变量未配置'}</span></div><div className="limiter-note"><ShieldCheck size={18} /><span>API Key 仅从运行服务电脑的 <code>DASHSCOPE_API_KEY</code> 环境变量读取，不经过网页，也不写入数据库。设置或更换后需要重启服务。</span></div><div className="settings-form-grid"><label className="field full-field"><span>API Endpoint</span><input value={form.baseUrl} onChange={(event) => update('baseUrl', event.target.value)} placeholder="https://dashscope.aliyuncs.com" /><small>默认北京公共端点。使用业务空间专属域名时，填写到域名根地址，不要附加 /api/v1。</small></label></div></section>
      <section className="panel settings-section"><div className="settings-title"><span><Sparkles size={21} /></span><div><h2>默认图像模型</h2><p>选择模型会带入官方默认提交限速，提额后可再调整</p></div></div><div className="model-option-grid">{models.map((model) => <button key={model.id} className={`model-option ${form.model === model.id ? 'selected' : ''}`} onClick={() => setForm((current) => ({ ...current, model: model.id, submitRpm: model.rpm, maxInflight: 10 }))}><span>{model.badge}</span>{form.model === model.id && <i><Check size={14} /></i>}<strong>{model.title}</strong><small>{model.note}</small><b>{model.rpm} <em>任务 / 分钟</em></b></button>)}</div><div className="settings-form-grid two-col"><label className="field"><span>默认输出尺寸</span><select value={form.size} onChange={(event) => update('size', event.target.value)}><option value="1024*1024">1024 × 1024</option><option value="1024*1536">1024 × 1536</option><option value="1536*1024">1536 × 1024</option><option value="1280*1280">1280 × 1280</option></select></label><label className="field"><span>失败最大重试</span><div className="input-suffix compact"><input type="number" min="1" max="10" value={form.maxRetries} onChange={(event) => update('maxRetries', Number(event.target.value))} /><span>次</span></div></label></div><label className="field"><span>默认服装提示词</span><textarea rows={7} value={form.basePrompt} onChange={(event) => update('basePrompt', event.target.value)} /></label><label className="field"><span>负向提示词（3.0 系列）</span><textarea rows={3} value={form.negativePrompt} onChange={(event) => update('negativePrompt', event.target.value)} /></label><div className="settings-toggles"><Toggle checked={form.promptExtend} onChange={(value) => update('promptExtend', value)} label="提示词智能改写" description="使用 direct 模式，兼容图生图" /><Toggle checked={form.enableThinking} onChange={(value) => update('enableThinking', value)} label="启用思考模式" description="可能提高质量，但会增加耗时" /><Toggle checked={form.watermark} onChange={(value) => update('watermark', value)} label="添加模型水印" description="默认关闭" /></div></section>
    </div>
    <aside className="settings-aside">
      <section className="panel settings-section"><div className="settings-title"><span><Gauge size={21} /></span><div><h2>全局限流</h2><p>所有子账号合并计算</p></div></div><label className="field"><span>任务提交 RPM</span><input type="number" min="1" max="10000" value={form.submitRpm} onChange={(event) => update('submitRpm', Number(event.target.value))} /><small>每分钟最多向百炼提交多少个视角任务</small></label><label className="field"><span>云端最大在途</span><input type="number" min="1" max="200" value={form.maxInflight} onChange={(event) => update('maxInflight', Number(event.target.value))} /><small>qwen-image 异步接口默认上限为 10</small></label><label className="field"><span>轮询间隔</span><div className="input-suffix compact"><input type="number" min="1000" max="60000" step="1000" value={form.pollIntervalMs} onChange={(event) => update('pollIntervalMs', Number(event.target.value))} /><span>毫秒</span></div></label><label className="field"><span>轮询接口 RPS</span><input type="number" min="1" max="20" value={form.pollRps} onChange={(event) => update('pollRps', Number(event.target.value))} /></label><label className="field"><span>云端任务超时</span><div className="input-suffix compact"><input type="number" min="5" max="1440" value={form.remoteTimeoutMinutes} onChange={(event) => update('remoteTimeoutMinutes', Number(event.target.value))} /><span>分钟</span></div><small>超时转人工复核，不自动重复提交</small></label><label className="field"><span>最低磁盘余量</span><div className="input-suffix compact"><input type="number" min="1" max="10000" value={form.minFreeGb} onChange={(event) => update('minFreeGb', Number(event.target.value))} /><span>GB</span></div><small>低于此值暂停新提交和结果下载</small></label><div className="limiter-note"><ShieldCheck size={17} /><span>遇到 429 或网络异常会指数退避，不会瞬间打满主账号。</span></div></section>
      <section className="panel goal-card"><div className="settings-title"><span><Zap size={21} /></span><div><h2>产能测算</h2><p>按提交额度估算，不代表云端实际耗时</p></div></div><label className="field"><span>每天原图目标</span><div className="input-suffix compact"><input type="number" min="1" value={dailyGoal} onChange={(event) => setDailyGoal(event.target.value)} /><span>件</span></div></label><label className="field"><span>每天运行时间</span><div className="input-suffix compact"><input type="number" min="1" max="24" value={workHours} onChange={(event) => setWorkHours(event.target.value)} /><span>小时</span></div></label><div className="goal-math"><span>每天目标产出</span><strong>{formatNumber(Number(dailyGoal || 0) * 8)} 张</strong><span>所需最低提交速率</span><strong>{formatNumber(requiredRpm)} RPM</strong></div><div className={`goal-result ${meetsGoal ? 'met' : ''}`}>{meetsGoal ? <Check size={17} /> : <CircleAlert size={17} />}<span>{meetsGoal ? '提交额度覆盖当前目标' : `当前配置不足，仍需向百炼申请提额或延长运行时间`}</span></div></section>
      <section className="panel settings-section"><div className="settings-title"><span><Database size={21} /></span><div><h2>数据库备份</h2><p>每天自动备份，保留最近 7 份</p></div></div><div className="limiter-note"><ShieldCheck size={17} /><span>备份包含账号、批次、任务和生成历史，不包含原图与结果图片；图片目录仍需纳入工厂文件备份。</span></div><button className="button ghost full" disabled={backingUp} onClick={createBackup}><Database size={16} />{backingUp ? '正在备份并校验…' : '立即备份数据库'}</button>{data.backupError && <small className="backup-error">自动备份失败：{data.backupError}</small>}{backup && <small className="backup-path">最近备份：{backup.file}</small>}</section>
      <button className="button primary full save-settings" disabled={saving} onClick={save}><Save size={17} />{saving ? '正在保存…' : '保存全部配置'}</button><p className="save-note">保存仅验证配置格式，不代表真实出图验收。请用 1 件样图完成首次测试。</p>
    </aside>
  </div>;
}
