import { useState } from 'react';
import { ArrowRight, Check, Eye, EyeOff, Layers3, ShieldCheck, Zap } from 'lucide-react';
import { api } from '../api.js';

export default function AuthScreen({ needsSetup, onAuthenticated }) {
  const [setup, setSetup] = useState(needsSetup);
  const [form, setForm] = useState({ username: '', displayName: '', password: '', confirm: '' });
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const update = (key, value) => setForm((current) => ({ ...current, [key]: value }));

  async function submit(event) {
    event.preventDefault();
    setError('');
    if (setup && form.password !== form.confirm) return setError('两次输入的密码不一致');
    setLoading(true);
    try {
      const result = await api(setup ? '/auth/setup' : '/auth/login', { method: 'POST', body: form });
      onAuthenticated(result.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return <main className="auth-page">
    <section className="auth-story">
      <div className="auth-brand"><BrandMark /><span>八面 <b>OCTA</b></span></div>
      <div className="auth-copy">
        <span className="eyebrow light">GARMENT IMAGE WORKFLOW</span>
        <h1>一张服装图，<br /><em>八个标准视角。</em></h1>
        <p>为服装团队打造的多视角影像生产台。批量调度、自动归档，让每一件衣服都有完整的视觉表达。</p>
      </div>
      <div className="view-orbit" aria-hidden="true">
        <div className="orbit-center"><Layers3 size={32} /><span>1 张原图</span></div>
        {['正面', '背面', '左侧', '右侧', '顶部', '底部', '前侧', '后侧'].map((label, index) => <div className={`orbit-item orbit-${index + 1}`} key={label}><span>{String(index + 1).padStart(2, '0')}</span>{label}</div>)}
      </div>
      <div className="auth-features"><span><Zap size={16} />高并发队列</span><span><ShieldCheck size={16} />主密钥隔离</span><span><Check size={16} />本地自动归档</span></div>
    </section>
    <section className="auth-form-wrap">
      <form className="auth-form" onSubmit={submit}>
        <span className="eyebrow">{setup ? 'WELCOME TO OCTA' : 'WELCOME BACK'}</span>
        <h2>{setup ? '创建主账号' : '登录生产台'}</h2>
        <p className="auth-subtitle">{setup ? '首次使用，请先初始化本机管理员账号。' : '使用主账号或同行子账号继续。'}</p>
        {setup && <label className="field"><span>你的称呼</span><input value={form.displayName} onChange={(event) => update('displayName', event.target.value)} placeholder="例如：设计部管理员" autoComplete="name" /></label>}
        <label className="field"><span>登录账号</span><input value={form.username} onChange={(event) => update('username', event.target.value)} placeholder="3–40 位字母、数字或 _ . -" autoComplete="username" required /></label>
        <label className="field"><span>密码</span><div className="password-input"><input type={showPassword ? 'text' : 'password'} value={form.password} onChange={(event) => update('password', event.target.value)} placeholder={setup ? '至少 8 位，请妥善保存' : '请输入密码'} autoComplete={setup ? 'new-password' : 'current-password'} required /><button type="button" onClick={() => setShowPassword((value) => !value)} aria-label="显示或隐藏密码">{showPassword ? <EyeOff size={18} /> : <Eye size={18} />}</button></div></label>
        {setup && <label className="field"><span>确认密码</span><input type="password" value={form.confirm} onChange={(event) => update('confirm', event.target.value)} placeholder="再次输入密码" autoComplete="new-password" required /></label>}
        {error && <div className="form-error">{error}</div>}
        <button className="button primary auth-submit" disabled={loading}>{loading ? '请稍候…' : setup ? '初始化并进入' : '登录'}<ArrowRight size={18} /></button>
        <div className="auth-note">{setup ? '主账号可分配同行账号与每日额度，百炼密钥仅在服务环境配置。' : 'API 密钥由主账号在服务环境统一配置，子账号无需接触。'}</div>
        {!needsSetup && <button className="text-button auth-switch" type="button" onClick={() => { setSetup((value) => !value); setError(''); }}>{setup ? '已有主账号？返回登录' : '尚未初始化？创建主账号'}</button>}
      </form>
      <footer className="auth-footer">OCTA STUDIO · LOCAL ASSET WORKSPACE</footer>
    </section>
  </main>;
}

export function BrandMark() {
  return <span className="brand-mark" aria-hidden="true">{Array.from({ length: 8 }, (_, index) => <i key={index} />)}</span>;
}
