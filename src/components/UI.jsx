import { useEffect } from 'react';
import { X, CheckCircle2, AlertCircle, Info, LoaderCircle } from 'lucide-react';

export function Modal({ title, subtitle, children, onClose, wide = false, className = '' }) {
  useEffect(() => {
    const listener = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className={`modal ${wide ? 'modal-wide' : ''} ${className}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-header">
          <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
          <button className="icon-button" onClick={onClose} aria-label="关闭"><X size={19} /></button>
        </header>
        {children}
      </section>
    </div>
  );
}

export function StatusBadge({ status, children }) {
  const type = ['succeeded', 'completed'].includes(status) ? 'success'
    : ['failed'].includes(status) ? 'danger'
      : ['running', 'submitting', 'submitted', 'polling', 'downloading'].includes(status) ? 'working'
        : ['partial'].includes(status) ? 'warning' : 'neutral';
  return <span className={`status-badge ${type}`}><i />{children}</span>;
}

export function ProgressBar({ value, total, tone = '' }) {
  const percent = total ? Math.min(100, Math.round((value / total) * 100)) : 0;
  return <div className={`progress-track ${tone}`}><div className="progress-fill" style={{ width: `${percent}%` }} /></div>;
}

export function EmptyState({ icon: Icon, title, description, action }) {
  return <div className="empty-state">{Icon && <div className="empty-icon"><Icon size={26} /></div>}<h3>{title}</h3><p>{description}</p>{action}</div>;
}

export function Spinner({ label = '处理中' }) {
  return <span className="spinner"><LoaderCircle size={16} className="spin" />{label}</span>;
}

export function Toasts({ items, dismiss }) {
  return <div className="toast-stack">{items.map((toast) => {
    const Icon = toast.type === 'error' ? AlertCircle : toast.type === 'info' ? Info : CheckCircle2;
    return <div className={`toast ${toast.type || 'success'}`} key={toast.id}><Icon size={18} /><span>{toast.message}</span><button onClick={() => dismiss(toast.id)}><X size={15} /></button></div>;
  })}</div>;
}

export function Toggle({ checked, onChange, label, description, disabled = false }) {
  return <label className={`toggle-row ${disabled ? 'disabled' : ''}`}><span><strong>{label}</strong>{description && <small>{description}</small>}</span><input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} disabled={disabled} /><span className="toggle-control" /></label>;
}
