import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowDownToLine, AudioLines, Check, ChevronDown, Clipboard, Clock3, Download, FileAudio, FileVideo, Link2, LoaderCircle, Music2, Scissors, Share2, ShieldCheck, Sparkles, Video, X } from 'lucide-react';
import SharePanel from './SharePanel.jsx';
import './style.css';

const API = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
const FALLBACK_API = (import.meta.env.VITE_FALLBACK_API_URL || import.meta.env.VITE_SHARE_API_URL || '').replace(/\/+$/, '');
const SHARE_API = (import.meta.env.VITE_SHARE_API_URL || API).replace(/\/+$/, '');
const sources = [
  { name: 'YouTube', hosts: ['youtube.com', 'youtu.be'] }, { name: 'Instagram', hosts: ['instagram.com'] },
  { name: 'TikTok', hosts: ['tiktok.com'] }, { name: 'Facebook', hosts: ['facebook.com', 'fb.watch'] },
  { name: 'X / Twitter', hosts: ['x.com', 'twitter.com'] }, { name: 'Vimeo', hosts: ['vimeo.com'] },
  { name: 'Reddit', hosts: ['reddit.com', 'redd.it'] }, { name: 'Pinterest', hosts: ['pinterest.com', 'pin.it'] }
];
function detectSource(value) {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
    if (/^([a-z0-9-]+\.)*pinterest\.[a-z.]+$/.test(host)) return 'Pinterest';
    return sources.find(s => s.hosts.some(h => host === h || host.endsWith('.' + h)))?.name || (host ? 'Unsupported source' : '');
  }
  catch { return ''; }
}
function formatDuration(seconds) { if (!seconds) return 'Duration unavailable'; const total = Math.floor(seconds), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60; return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`; }
function formatTimeInput(raw) {
  const digits = raw.replace(/\D/g, '').slice(0, 6);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, -2)}:${digits.slice(-2)}`;
  return `${digits.slice(0, -4)}:${digits.slice(-4, -2)}:${digits.slice(-2)}`;
}
function parseTimeSeconds(val) {
  const s = String(val || '').trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (/^\d{1,3}(?::\d{1,2}){1,2}$/.test(s)) {
    const p = s.split(':').map(Number);
    if (p.length === 2) return p[1] < 60 ? p[0] * 60 + p[1] : NaN;
    return p[1] < 60 && p[2] < 60 ? p[0] * 3600 + p[1] * 60 + p[2] : NaN;
  }
  return NaN;
}
function subscribeProgress(base, jobId, onUpdate) {
  const es = new EventSource(`${base}/api/progress-stream/${jobId}`);
  es.onmessage = e => {
    try {
      const data = JSON.parse(e.data);
      onUpdate(data);
      if (data.done) es.close();
    } catch {}
  };
  es.onerror = () => es.close();
  return () => es.close();
}

function App() {
  const initialShareId = useMemo(() => new URLSearchParams(window.location.search).get('share') || '', []);
  const [view, setView] = useState(initialShareId ? 'share' : 'download');
  const [url, setUrl] = useState(''); const [info, setInfo] = useState(null); const [mode, setMode] = useState('video'); const [quality, setQuality] = useState('720'); const [audioType, setAudioType] = useState('normal');
  const [start, setStart] = useState(''); const [end, setEnd] = useState(''); const [loading, setLoading] = useState(false); const [fetchProgress, setFetchProgress] = useState(null);
  const [downloading, setDownloading] = useState(false); const [progress, setProgress] = useState(null); const [statusTick, setStatusTick] = useState(0); const [error, setError] = useState(''); const [trimOpen, setTrimOpen] = useState(false); const [installPrompt, setInstallPrompt] = useState(null);
  const source = useMemo(() => detectSource(url.trim()), [url]);
  useEffect(() => {
    if (!downloading) { setStatusTick(0); return; }
    const t = setInterval(() => setStatusTick(n => n + 1), 2400);
    return () => clearInterval(t);
  }, [downloading]);
  const liveMessages = mode === 'audio' && audioType.endsWith('-ai')
    ? [
        'Analyzing audio waveform & frequencies...',
        'AI Studio is separating vocals & music...',
        'Isolating clean stems layer by layer...',
        'Polishing clarity & removing background bleed...',
        'Encoding crisp studio-grade MP3...'
      ]
    : [
        'Connecting to media stream...',
        'Fetching high-speed media chunks...',
        'Syncing audio & video tracks...',
        'Finalizing your file for download...'
      ];
  const liveMessage = liveMessages[statusTick % liveMessages.length];
  const trimInfo = useMemo(() => {
    if (!start && !end) return null;
    const s = start ? parseTimeSeconds(start) : 0;
    const e = end ? parseTimeSeconds(end) : null;
    if (Number.isNaN(s) || Number.isNaN(e)) return { error: 'Invalid time format' };
    if (e === null) return null;
    if (e <= s) return { error: 'End time must be after start time' };
    const diff = Math.round(e - s);
    return { seconds: diff, formatted: formatDuration(diff) };
  }, [start, end]);
  useEffect(() => {
    const onPrompt = e => { e.preventDefault(); setInstallPrompt(e); };
    const onInstalled = () => setInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => { window.removeEventListener('beforeinstallprompt', onPrompt); window.removeEventListener('appinstalled', onInstalled); };
  }, []);
  const clearMedia = () => { setInfo(null); setError(''); setStart(''); setEnd(''); setTrimOpen(false); setAudioType('normal'); };
  const [apiBase, setApiBase] = useState(API);
  const fetchWithFallback = async (path, options, jobId, onProgress) => {
    const bases = FALLBACK_API && FALLBACK_API !== API ? [API, FALLBACK_API] : [API];
    let lastErr;
    for (const base of bases) {
      const closeStream = jobId ? subscribeProgress(base, jobId, onProgress) : () => {};
      try {
        const res = await fetch(`${base}${path}`, options);
        if (res.status >= 502 && bases.length > 1 && base !== bases[bases.length - 1]) {
          closeStream();
          continue;
        }
        setApiBase(base);
        return { res, closeStream };
      } catch (err) {
        closeStream();
        lastErr = err;
      }
    }
    throw lastErr || new Error('Could not connect to the downloader server.');
  };
  const fetchInfo = async () => {
    if (!url.trim()) { setError('Paste a video link to get started.'); return; }
    const jobId = crypto.randomUUID?.() || `info-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setLoading(true); clearMedia(); setFetchProgress({ stage: 'Fetching media...', percent: 5 });
    let closeStream = () => {};
    try {
      const out = await fetchWithFallback('/api/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url.trim(), jobId }) }, jobId, setFetchProgress);
      closeStream = out.closeStream;
      const d = await out.res.json(); if (!out.res.ok) throw new Error(d.error || 'Could not fetch this link.'); setInfo(d);
    }
    catch (e) { setError(e.message || 'Could not connect to the downloader server.'); }
    finally { closeStream(); setLoading(false); setFetchProgress(null); }
  };
  const download = async () => {
    const jobId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setDownloading(true); setError(''); setProgress({ stage: 'Starting download...', percent: 0, speed: '', eta: '' });
    const base = apiBase || API;
    const closeStream = subscribeProgress(base, jobId, setProgress);
    try {
      const r = await fetch(`${base}/api/download`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url.trim(), mode, quality, audioType, start, end, jobId }) });
      if (!r.ok) { const d = await r.json(); throw new Error(d.error || 'Download failed.'); }
      const blob = await r.blob(); const disposition = r.headers.get('content-disposition') || ''; const match = disposition.match(/filename="?([^";]+)"?/i);
      const objectUrl = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = objectUrl; a.download = match?.[1] || `sa-downloader.${mode === 'audio' ? 'mp3' : 'mp4'}`; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(objectUrl);
    } catch (e) { setError(e.message || 'Download failed.'); } finally { closeStream(); setDownloading(false); setProgress(null); }
  };
  const reset = () => { if (downloading) return; setUrl(''); clearMedia(); };
  const closeModal = () => { if (downloading) return; clearMedia(); };
  useEffect(() => {
    if (!info) return;
    const onKey = e => { if (e.key === 'Escape') closeModal(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [info, downloading]);
  return <main className="page-shell">
    <nav className="nav"><a className="brand" href="#top" onClick={() => setView('download')}><span className="brand-mark"><ArrowDownToLine size={19}/></span><span>SA <b>DOWNLOADER</b></span></a><div className="nav-actions">{installPrompt && <button className="install-btn" onClick={async () => { installPrompt.prompt(); await installPrompt.userChoice; setInstallPrompt(null); }}><Download size={14}/> Install app</button>}<span className="nav-note"><span className="live-dot"/> Simple. Fast. Free.</span></div></nav>
    <div className="subnav-bar"><button className={view === 'share' ? 'share-nav-btn active' : 'share-nav-btn'} onClick={() => setView(v => v === 'share' ? 'download' : 'share')}><Share2 size={13}/> {view === 'share' ? 'Back to Downloader' : 'SA SHARE'}</button></div>
    <section className="hero" id="top"><div className="eyebrow"><Sparkles size={14}/> {view === 'share' ? 'DIRECT P2P FILE SHARING' : 'YOUR MEDIA, YOUR WAY'}</div><h1>{view === 'share' ? <>Share directly.<br/><span>No cloud needed.</span></> : <>Everything you want.<br/><span>One simple download.</span></>}</h1><p className="hero-copy">{view === 'share' ? <>Send photos, videos, audio, and documents directly device-to-device.<br className="desktop"/> 1-hour links, individual approval, and ZIP downloads.</> : <>Save videos and audio from supported public links.<br className="desktop"/> No complicated steps. Just paste and go.</>}</p>
      {view === 'share' ? <SharePanel apiBase={SHARE_API} initialShareId={initialShareId} onBack={() => { setView('download'); window.history.replaceState({}, '', '/'); }}/> : <div className="download-card">
        <div className="card-top"><div><span className="step-label">01 / ADD YOUR LINK</span><h2>Paste a video URL</h2></div><span className="link-icon"><Link2 size={19}/></span></div>
        <div className="url-box"><Link2 size={18} className="url-icon"/><input value={url} onChange={e => { setUrl(e.target.value); clearMedia(); }} onKeyDown={e => e.key === 'Enter' && fetchInfo()} placeholder="https:// paste your link here" aria-label="Video URL"/><button className="paste-btn" onClick={async () => { try { setUrl(await navigator.clipboard.readText()); clearMedia(); } catch { setError('Clipboard permission was not available. Paste your link manually.'); } }}><Clipboard size={15}/> Paste</button></div>
        <div className="source-row"><div className="source-detect">{source && <><span className={source === 'Unsupported source' ? 'source-dot muted' : 'source-dot'}/>{source === 'Unsupported source' ? 'Source not supported' : `Detected: ${source}`}</>}</div><span className="secure"><ShieldCheck size={14}/> Public links only</span></div>
        <button className="primary-btn" onClick={fetchInfo} disabled={loading || !url.trim()}>{loading ? <><LoaderCircle className="spin" size={18}/> {`${fetchProgress?.stage || 'Fetching media...'} ${Math.round(fetchProgress?.percent || 0)}%`}</> : <>Fetch media <ArrowDownToLine size={18}/></>}</button>
        {loading && fetchProgress && <div className="progress-track"><div className="progress-fill" style={{ width: `${Math.max(6, fetchProgress.percent || 0)}%` }}/></div>}
        {error && !info && <div className="error"><X size={16}/>{error}</div>}
      </div>}
      {info && <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && closeModal()}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-label="Media options">
          <div className="result-heading"><span className="step-label">02 / MEDIA FOUND</span><button className="reset-btn" onClick={reset} disabled={downloading}>Start over <X size={14}/></button></div>
          <div className="media-info">{info.thumbnail ? <img src={info.thumbnail} alt="Media thumbnail"/> : <div className="thumbnail-fallback"><FileVideo/></div>}<div className="media-text"><h3>{info.title}</h3><p>{info.uploader || info.source} <span>·</span> <Clock3 size={13}/> {formatDuration(info.duration)}</p></div></div>
          <div className="section-divider"/><span className="step-label">03 / CHOOSE YOUR FORMAT</span><div className="format-options"><button className={mode === 'video' ? 'format-option selected' : 'format-option'} onClick={() => setMode('video')}><span className="format-icon"><Video size={19}/></span><span><b>Video</b><small>MP4 · With sound</small></span>{mode === 'video' && <Check className="format-check" size={17}/>}</button><button className={mode === 'audio' ? 'format-option selected' : 'format-option'} onClick={() => setMode('audio')}><span className="format-icon"><Music2 size={19}/></span><span><b>Audio</b><small>MP3 · Audio only</small></span>{mode === 'audio' && <Check className="format-check" size={17}/>}</button></div>
          {mode === 'video' && <div className="quality-row">{[['480','480p · Fast'],['720','720p · Balanced'],['1080','1080p · HD'],['best','Best']].map(([q, label]) => <button key={q} className={quality === q ? 'quality-pill selected' : 'quality-pill'} onClick={() => setQuality(q)}>{label}</button>)}</div>}
          {mode === 'audio' && <div className="quality-row">{[['normal','Normal Audio'],['vocals','Vocals · Fast'],['music','Music · Fast'],['vocals-ai','Vocals · AI Studio'],['music-ai','Music · AI Studio']].map(([t, label]) => <button key={t} className={audioType === t ? 'quality-pill selected' : 'quality-pill'} onClick={() => setAudioType(t)}>{label}</button>)}</div>}
          <button className="trim-toggle" onClick={() => setTrimOpen(!trimOpen)}><span><Scissors size={17}/> Trim your media <small>{trimInfo?.seconds ? `${trimInfo.formatted}` : 'Optional'}</small></span><ChevronDown className={trimOpen ? 'chevron up' : 'chevron'}/></button>
          {trimOpen && <div className="trim-fields"><label>Start time<input type="text" inputMode="numeric" placeholder="0:00 (e.g. 12:35)" value={start} onChange={e => setStart(formatTimeInput(e.target.value))}/></label><label>End time<input type="text" inputMode="numeric" placeholder={info.duration ? formatDuration(info.duration) : '16:34'} value={end} onChange={e => setEnd(formatTimeInput(e.target.value))}/></label>{trimInfo && <div className={trimInfo.error ? 'trim-summary warn' : 'trim-summary'}>{trimInfo.error || <>Total trim time: <b>{trimInfo.formatted}</b> ({trimInfo.seconds}s)</>}</div>}<p>Type digits (e.g. 1235 → 12:35 or 10530 → 1:05:30). Leave both empty for full media.</p></div>}
          {error && <div className="error"><X size={16}/>{error}</div>}
          <button className="primary-btn final-download" onClick={download} disabled={downloading}>{downloading ? <><LoaderCircle className="spin" size={18}/> {progress ? `${progress.stage} ${Math.round(progress.percent || 0)}%${progress.eta ? ` · ETA ${progress.eta}` : ''}` : 'Preparing your file...'}</> : <><Download size={18}/> {mode === 'audio' ? (audioType.startsWith('vocals') ? 'Download Vocals (MP3)' : audioType.startsWith('music') ? 'Download Music (MP3)' : 'Download MP3 audio') : 'Download video'}</>}</button>
          {downloading && progress && <div className="progress-track"><div className="progress-fill" style={{ width: `${Math.max(4, progress.percent || 0)}%` }}/></div>}
          <p className="processing-note">{downloading ? <span key={statusTick} className="live-msg"><Sparkles size={12}/> {liveMessage}{progress?.speed ? ` · ${progress.speed}` : ''}</span> : 'Processing time depends on the source and file size.'}</p>
        </div>
      </div>}
      <div className="platforms"><span>SUPPORTED SOURCE DETECTION</span><div>{['YouTube','Instagram','TikTok','Facebook','X / Twitter','Vimeo','Reddit','Pinterest'].map(s => <span key={s}>{s}</span>)}</div></div>
    </section>
    <section className="how"><div className="how-title"><span className="step-label">MADE TO BE EASY</span><h2>Three steps. That's it.</h2></div><div className="steps"><article><span>01</span><div className="step-icon"><Link2/></div><h3>Paste your link</h3><p>Copy a public video URL and drop it into the box.</p></article><article><span>02</span><div className="step-icon"><AudioLines/></div><h3>Choose what you need</h3><p>Pick video or audio, and trim the exact section if you like.</p></article><article><span>03</span><div className="step-icon"><Download/></div><h3>Download & enjoy</h3><p>Your file is prepared and saved directly to your device.</p></article></div></section>
    <footer><a className="brand" href="#top"><span className="brand-mark"><ArrowDownToLine size={17}/></span><span>SA <b>DOWNLOADER</b></span></a><p>Only download content you own or have permission to use. Respect creators and platform terms.</p><span className="copyright">© {new Date().getFullYear()} SA DOWNLOADER</span></footer>
  </main>;
}

createRoot(document.getElementById('root')).render(<App/>);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone) {
  window.addEventListener('wheel', e => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
  window.addEventListener('gesturestart', e => e.preventDefault());
}
