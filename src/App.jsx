import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import AuthScreen from './components/AuthScreen.jsx';
import Shell from './components/Shell.jsx';
import { Toasts } from './components/UI.jsx';
import Production from './pages/Production.jsx';
import Tasks from './pages/Tasks.jsx';
import History from './pages/History.jsx';
import Team from './pages/Team.jsx';
import Settings from './pages/Settings.jsx';

export default function App() {
  const [user, setUser] = useState(null);
  const [needsSetup, setNeedsSetup] = useState(null);
  const [config, setConfig] = useState(null);
  const [page, setPage] = useState('production');
  const [dailyCreated, setDailyCreated] = useState(0);
  const [toasts, setToasts] = useState([]);
  const [activityKey, setActivityKey] = useState(0);

  const toast = useCallback((message, type = 'success') => {
    const id = crypto.randomUUID();
    setToasts((items) => [...items.slice(-3), { id, message, type }]);
    setTimeout(() => setToasts((items) => items.filter((item) => item.id !== id)), 4500);
  }, []);
  const dismiss = useCallback((id) => setToasts((items) => items.filter((item) => item.id !== id)), []);

  const loadConfig = useCallback(async () => {
    try { setConfig(await api('/config')); } catch { /* login flow handles expired sessions */ }
  }, []);
  const loadMe = useCallback(async () => {
    const result = await api('/auth/me');
    setUser(result.user);
    setDailyCreated(result.dailyCreated);
    return result.user;
  }, []);

  useEffect(() => {
    let active = true;
    async function bootstrap() {
      try {
        const status = await api('/auth/status');
        if (!active) return;
        setNeedsSetup(status.needsSetup);
        if (!status.needsSetup) {
          try {
            await loadMe();
            await loadConfig();
          } catch { /* logged-out state */ }
        }
      } catch (error) {
        toast(error.message, 'error');
        setNeedsSetup(false);
      }
    }
    bootstrap();
    const unauthorized = () => { setUser(null); setConfig(null); setNeedsSetup(false); };
    window.addEventListener('octa:unauthorized', unauthorized);
    return () => { active = false; window.removeEventListener('octa:unauthorized', unauthorized); };
  }, [loadConfig, loadMe, toast]);

  async function authenticated(loggedInUser) {
    setUser(loggedInUser);
    setNeedsSetup(false);
    setPage('production');
    await Promise.all([loadConfig(), loadMe()]);
  }

  async function logout() {
    try { await api('/auth/logout', { method: 'POST' }); } catch { /* local session is cleared regardless */ }
    setUser(null);
    setConfig(null);
    setPage('production');
  }

  function activity() {
    setActivityKey((value) => value + 1);
    loadMe().catch(() => {});
  }

  if (needsSetup === null) return <div className="app-loading"><span className="loading-logo">八面 <b>OCTA</b></span><i /><p>正在连接本地生产服务</p></div>;
  if (!user) return <><AuthScreen needsSetup={needsSetup} onAuthenticated={authenticated} /><Toasts items={toasts} dismiss={dismiss} /></>;

  return <>
    <Shell user={user} page={page} onPage={setPage} onLogout={logout} config={config} dailyCreated={dailyCreated}>
      {page === 'production' && <Production user={user} config={config} onNavigate={setPage} toast={toast} onActivity={activity} />}
      {page === 'tasks' && <Tasks user={user} config={config} toast={toast} onConfig={loadConfig} activityKey={activityKey} />}
      {page === 'history' && <History toast={toast} />}
      {page === 'team' && user.role === 'admin' && <Team toast={toast} />}
      {page === 'settings' && user.role === 'admin' && <Settings toast={toast} onConfig={loadConfig} />}
    </Shell>
    <Toasts items={toasts} dismiss={dismiss} />
  </>;
}
