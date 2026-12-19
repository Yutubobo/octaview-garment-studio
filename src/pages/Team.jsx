import { useCallback, useState } from 'react';
import { KeyRound, Pencil, Plus, ShieldCheck, UserCheck, UserRound, UsersRound, UserX } from 'lucide-react';
import { api, formatNumber, formatTime } from '../api.js';
import { usePolling } from '../hooks.js';
import { Modal, StatusBadge } from '../components/UI.jsx';

export default function Team({ toast }) {
  const [users, setUsers] = useState([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [resetUser, setResetUser] = useState(null);
  const [form, setForm] = useState({ username: '', displayName: '', password: '', dailyQuota: 500, maxConcurrent: 10, priority: 3 });
  const [newPassword, setNewPassword] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try { setUsers((await api('/users')).users); } catch (error) { toast(error.message, 'error'); }
  }, [toast]);
  usePolling(load, 10000);

  async function createUser(event) {
    event.preventDefault();
    setSaving(true);
    try {
      await api('/users', { method: 'POST', body: { ...form, dailyQuota: Number(form.dailyQuota), maxConcurrent: Number(form.maxConcurrent), priority: Number(form.priority) } });
      toast(`已为 ${form.displayName} 创建同行账号`);
      setCreateOpen(false);
      setForm({ username: '', displayName: '', password: '', dailyQuota: 500, maxConcurrent: 10, priority: 3 });
      load();
    } catch (error) { toast(error.message, 'error'); } finally { setSaving(false); }
  }

  async function updateUser(id, values, message) {
    try {
      await api(`/users/${id}`, { method: 'PATCH', body: values });
      toast(message);
      load();
    } catch (error) { toast(error.message, 'error'); }
  }

  async function resetPassword(event) {
    event.preventDefault();
    setSaving(true);
    try {
      await api(`/users/${resetUser.id}`, { method: 'PATCH', body: { password: newPassword } });
      toast('密码已重置，该账号的旧登录会话已失效');
      setResetUser(null);
      setNewPassword('');
    } catch (error) { toast(error.message, 'error'); } finally { setSaving(false); }
  }

  const memberCount = users.filter((user) => user.role === 'member').length;
  return <>
    <section className="team-summary"><div><span className="team-summary-icon"><UsersRound size={25} /></span><div><strong>{memberCount}</strong><span>个同行子账号</span></div></div><p>子账号拥有独立任务、历史和本地目录，模型调用统一经过主账号的 API Key 与全局限速器。</p><button className="button primary" onClick={() => setCreateOpen(true)}><Plus size={17} />分配同行账号</button></section>
    <section className="panel team-panel"><div className="panel-heading"><div><h2>账号与每日额度</h2><p>额度按每天创建的服装任务件数计算，1 件对应 8 张目标图片</p></div></div><div className="team-table-wrap"><table className="jobs-table team-table"><thead><tr><th>成员</th><th>角色</th><th>今日 / 累计任务</th><th>每日原图额度</th><th>最大在途</th><th>优先级</th><th>状态</th><th>创建时间</th><th /></tr></thead><tbody>{users.map((user) => <tr key={user.id}><td><div className="member-cell"><span className="avatar"><UserRound size={17} /></span><div><strong>{user.displayName}</strong><span>@{user.username}</span></div></div></td><td><span className={`role-pill ${user.role}`}>{user.role === 'admin' ? <ShieldCheck size={14} /> : <UserCheck size={14} />}{user.role === 'admin' ? '主账号' : '同行账号'}</span></td><td><strong>{formatNumber(user.todayJobs || 0)}</strong><span className="table-subtext"> / {formatNumber(user.totalJobs || 0)} 件</span></td><td>{user.role === 'admin' ? <span>不限</span> : <label className="quota-input"><input type="number" min="1" max="100000" defaultValue={user.dailyQuota} onBlur={(event) => Number(event.target.value) !== user.dailyQuota && updateUser(user.id, { dailyQuota: Number(event.target.value) }, '每日额度已更新')} /><span>件</span></label>}</td><td><label className="quota-input"><input type="number" min="1" max="200" defaultValue={user.maxConcurrent} onBlur={(event) => Number(event.target.value) !== user.maxConcurrent && updateUser(user.id, { maxConcurrent: Number(event.target.value) }, '单账号在途上限已更新')} /><span>视角</span></label></td><td><select className="priority-select" value={user.priority} onChange={(event) => updateUser(user.id, { priority: Number(event.target.value) }, '调度优先级已更新')}><option value="1">1 · 低</option><option value="2">2</option><option value="3">3 · 标准</option><option value="4">4</option><option value="5">5 · 高</option></select></td><td><StatusBadge status={user.active ? 'succeeded' : 'neutral'}>{user.active ? '正常' : '已停用'}</StatusBadge></td><td>{formatTime(user.createdAt)}</td><td>{user.role === 'member' && <div className="row-actions"><button className="icon-button" title="重置密码" onClick={() => setResetUser(user)}><KeyRound size={17} /></button><button className="icon-button" title={user.active ? '停用账号' : '启用账号'} onClick={() => updateUser(user.id, { active: !user.active }, user.active ? '账号已停用，所有会话已退出' : '账号已启用')}>{user.active ? <UserX size={17} /> : <Pencil size={17} />}</button></div>}</td></tr>)}</tbody></table></div></section>
    <div className="security-callout"><ShieldCheck size={21} /><div><strong>密钥不会下发给同行</strong><p>子账号登录后只能使用生成功能，无法查看团队列表、API Key 或修改全局限速。请通过安全渠道单独告知初始密码。</p></div></div>
    {createOpen && <Modal title="分配同行子账号" subtitle="创建后，将登录账号和初始密码分别发送给同行。" onClose={() => setCreateOpen(false)}><form onSubmit={createUser}><div className="modal-body form-stack"><label className="field"><span>同行名称</span><input required value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} placeholder="例如：杭州摄影组" /></label><label className="field"><span>登录账号</span><input required pattern="[a-zA-Z0-9_.\-]{3,40}" value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} placeholder="字母、数字或 _ . -" /></label><label className="field"><span>初始密码</span><input required minLength="8" type="password" value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} placeholder="至少 8 位" autoComplete="new-password" /></label><label className="field"><span>每日原图额度</span><div className="input-suffix"><input required type="number" min="1" max="100000" value={form.dailyQuota} onChange={(event) => setForm({ ...form, dailyQuota: event.target.value })} /><span>件 / 天（目标 {formatNumber(Number(form.dailyQuota || 0) * 8)} 张）</span></div></label><label className="field"><span>单账号最大在途</span><div className="input-suffix"><input required type="number" min="1" max="200" value={form.maxConcurrent} onChange={(event) => setForm({ ...form, maxConcurrent: event.target.value })} /><span>个视角任务</span></div></label><label className="field"><span>调度优先级</span><select value={form.priority} onChange={(event) => setForm({ ...form, priority: event.target.value })}><option value="1">1 · 低</option><option value="2">2 · 较低</option><option value="3">3 · 标准</option><option value="4">4 · 较高</option><option value="5">5 · 高</option></select><small>同优先级账号轮流调度，高优先级获得更多提交机会</small></label></div><footer className="modal-footer"><button type="button" className="button ghost" onClick={() => setCreateOpen(false)}>取消</button><button className="button primary" disabled={saving}>{saving ? '正在创建…' : '创建子账号'}</button></footer></form></Modal>}
    {resetUser && <Modal title={`重置 ${resetUser.displayName} 的密码`} subtitle="保存后，该成员现有登录会话会立即失效。" onClose={() => setResetUser(null)}><form onSubmit={resetPassword}><div className="modal-body"><label className="field"><span>新密码</span><input autoFocus required minLength="8" type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} placeholder="至少 8 位" autoComplete="new-password" /></label></div><footer className="modal-footer"><button type="button" className="button ghost" onClick={() => setResetUser(null)}>取消</button><button className="button primary" disabled={saving}>确认重置</button></footer></form></Modal>}
  </>;
}
