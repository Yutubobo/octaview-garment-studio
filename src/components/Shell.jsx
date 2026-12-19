import { useState } from 'react';
import { Aperture, Images, ListChecks, History, UsersRound, Settings2, LogOut, Menu, X, ChevronDown, CircleGauge, TriangleAlert } from 'lucide-react';
import { BrandMark } from './AuthScreen.jsx';
import { api, formatNumber } from '../api.js';
import { usePolling } from '../hooks.js';

const PAGE_META = {
  production: { title: '生产台', subtitle: '从一张原图，到完整的八视角产品资产', icon: Images },
  tasks: { title: '任务中心', subtitle: '监控云端生成进度与本地归档状态', icon: ListChecks },
  history: { title: '生成记录', subtitle: '查看历史结果、输出目录与生成清单', icon: History },
  team: { title: '团队账号', subtitle: '分配同行子账号，统一使用主账号模型额度', icon: UsersRound },
  settings: { title: '模型与配额', subtitle: '管理百炼连接、生成参数与全局限流', icon: Settings2 },
};

export default function Shell({ user, page, onPage, onLogout, config, dailyCreated, children }) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const [health, setHealth] = useState(null);
  usePolling(async () => {
    try { setHealth(await api('/health')); } catch { /* the connection indicator reports service outages */ }
  }, 15000);
  const nav = [
    { id: 'production', label: '生产台', icon: Images },
    { id: 'tasks', label: '任务中心', icon: ListChecks },
    { id: 'history', label: '生成记录', icon: History },
    ...(user.role === 'admin' ? [
      { id: 'team', label: '团队账号', icon: UsersRound, section: '管理与配置' },
      { id: 'settings', label: '模型与配额', icon: Settings2 },
    ] : []),
  ];
  const meta = PAGE_META[page] || PAGE_META.production;
  return <div className="app-shell">
    {mobileOpen && <div className="sidebar-scrim" onClick={() => setMobileOpen(false)} />}
    <aside className={`sidebar ${mobileOpen ? 'mobile-open' : ''}`}>
      <div className="sidebar-brand"><BrandMark /><div>八面 <b>OCTA</b><small>服装影像生产台</small></div><button className="mobile-close" onClick={() => setMobileOpen(false)}><X size={20} /></button></div>
      <nav className="sidebar-nav">
        <span className="nav-section-label">工作空间</span>
        {nav.map((item) => <div key={item.id}>{item.section && <span className="nav-section-label secondary">{item.section}</span>}<button className={page === item.id ? 'active' : ''} onClick={() => { onPage(item.id); setMobileOpen(false); }}><item.icon size={19} /><span>{item.label}</span>{item.id === 'tasks' && dailyCreated > 0 && <i className="nav-live-dot" />}</button></div>)}
      </nav>
      <div className="sidebar-quota">
        <div className="quota-icon"><CircleGauge size={19} /></div>
        <div><span>今日任务额度</span><strong>{formatNumber(dailyCreated)} <small>/ {user.role === 'admin' ? '不限' : `${formatNumber(user.dailyQuota)} 件`}</small></strong></div>
        <div className="quota-track"><i style={{ width: `${user.role === 'admin' ? Math.min(100, dailyCreated / 40) : Math.min(100, (dailyCreated / user.dailyQuota) * 100)}%` }} /></div>
      </div>
      <div className="sidebar-foot"><span className="service-dot" /><div>本地生产服务<small>数据保存在本机</small></div><Aperture size={18} /></div>
    </aside>
    <div className="main-column">
      <header className="topbar">
        <button className="mobile-menu" onClick={() => setMobileOpen(true)}><Menu size={21} /></button>
        <div className="page-heading"><h1>{meta.title}</h1><p>{meta.subtitle}</p></div>
        <div className="topbar-actions">
          {config?.mockMode && <span className="demo-pill">演示模式 · 不计费</span>}
          <span className="connection-pill"><i />服务运行中</span>
          <div className="user-menu-wrap">
            <button className="user-trigger" onClick={() => setUserOpen((value) => !value)}><span className="avatar">{user.displayName.slice(0, 1).toUpperCase()}</span><span><strong>{user.displayName}</strong><small>{user.role === 'admin' ? '主账号' : '同行账号'}</small></span><ChevronDown size={15} /></button>
            {userOpen && <div className="user-dropdown"><div><strong>{user.displayName}</strong><span>@{user.username}</span></div><button onClick={onLogout}><LogOut size={16} />退出登录</button></div>}
          </div>
        </div>
      </header>
      {health && !health.storage.ok && <div className="health-alert" role="alert"><TriangleAlert size={19} /><div><strong>磁盘空间不足，生产保护已启用</strong><span>当前剩余 {health.storage.freeGb.toFixed(1)}GB，低于保护线 {health.storage.minimumFreeGb}GB。新付费提交和结果下载已暂停，释放空间后自动继续。</span></div></div>}
      <main className="page-content">{children}</main>
    </div>
  </div>;
}
