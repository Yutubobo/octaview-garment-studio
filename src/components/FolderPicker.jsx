import { useCallback, useEffect, useState } from 'react';
import { ArrowUp, Folder, FolderOpen, HardDrive, Home, Image, RefreshCw } from 'lucide-react';
import { api } from '../api.js';
import { Modal, Spinner } from './UI.jsx';

export default function FolderPicker({ initialPath, onSelect, onClose }) {
  const [data, setData] = useState(null);
  const [pathInput, setPathInput] = useState(initialPath || '');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (target) => {
    setLoading(true);
    setError('');
    try {
      const result = await api('/fs/list', { method: 'POST', body: { path: target || '' } });
      setData(result);
      setPathInput(result.current);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(initialPath); }, [load, initialPath]);

  return <Modal title="选择图片文件夹" subtitle="浏览的是运行八面服务的电脑；生成结果也会保存到这台电脑。" onClose={onClose} wide className="folder-modal">
    <div className="folder-path-bar"><FolderOpen size={19} /><input value={pathInput} onChange={(event) => setPathInput(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && load(pathInput)} placeholder="输入本地文件夹路径" /><button className="button secondary small" onClick={() => load(pathInput)}>前往</button><button className="icon-button" onClick={() => load(data?.current)} title="刷新"><RefreshCw size={17} /></button></div>
    <div className="folder-browser">
      <aside className="folder-shortcuts">
        <span>快速位置</span>
        {data?.quickPaths.map((item) => <button key={item.path} onClick={() => load(item.path)}><Home size={16} /><span>{item.name}</span></button>)}
        <span>此电脑</span>
        {data?.roots.map((item) => <button key={item.path} onClick={() => load(item.path)}><HardDrive size={16} /><span>{item.name}</span></button>)}
      </aside>
      <div className="folder-list">
        <div className="folder-list-toolbar"><button className="text-button" disabled={!data?.parent} onClick={() => load(data.parent)}><ArrowUp size={16} />上一级</button>{data && <span>当前文件夹含 {data.imageCount} 张图片</span>}</div>
        {loading ? <div className="folder-loading"><Spinner label="正在读取文件夹" /></div> : error ? <div className="form-error">{error}</div> : <div className="folder-items">{data?.directories.length ? data.directories.map((directory) => <button key={directory.path} onClick={() => load(directory.path)}><Folder size={21} fill="currentColor" /><span>{directory.name}</span></button>) : <div className="folder-empty">此文件夹没有可进入的子文件夹</div>}</div>}
      </div>
    </div>
    <footer className="modal-footer"><span className="selected-folder-path">{data?.current || '未选择'}</span><div><button className="button ghost" onClick={onClose}>取消</button><button className="button primary" disabled={!data?.current} onClick={() => onSelect(data.current)}><Image size={17} />使用当前文件夹</button></div></footer>
  </Modal>;
}
