import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  Archive, Check, Clock3, Copy, Download, FileText, FolderUp,
  PauseCircle, QrCode, RefreshCw, ScanLine, Share2, ShieldAlert, ShieldCheck, Trash2, Wifi, X
} from 'lucide-react';

const CHUNK_SIZE = 64 * 1024;

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

function getWsUrl(apiBase) {
  if (apiBase) return `${apiBase.replace(/^http/i, 'ws')}/ws`;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

export default function SharePanel({ apiBase, initialShareId, onBack }) {
  const [tab, setTab] = useState(initialShareId ? 'receive' : 'send');
  const [activeShareId, setActiveShareId] = useState(initialShareId || '');
  const [shareId, setShareId] = useState(initialShareId || '');
  const [joinInput, setJoinInput] = useState('');
  const [files, setFiles] = useState([]);
  const [senderToken, setSenderToken] = useState('');
  const [expiresAt, setExpiresAt] = useState(null);
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');

  // Sender state
  const [pendingRequests, setPendingRequests] = useState([]);
  const [approvedPeers, setApprovedPeers] = useState([]); // [{ receiverId, deviceName, status, progress }]
  const [senderConnecting, setSenderConnecting] = useState(false);

  // Receiver state
  const [roomInfo, setRoomInfo] = useState(null);
  const [deviceName, setDeviceName] = useState(() => navigator.platform || 'My Device');
  const [rxStatus, setRxStatus] = useState('idle'); // idle | pending | approved | paused | transferring | done | rejected | revoked | expired | error
  const [rxError, setRxError] = useState('');
  const [receivedFiles, setReceivedFiles] = useState([]); // [{ name, size, type, blob, url }]
  const [rxProgress, setRxProgress] = useState({ fileIndex: 0, fileBytes: 0, totalReceived: 0, totalSize: 0 });
  const [zipping, setZipping] = useState(false);

  const wsRef = useRef(null);
  const iceRef = useRef([{ urls: 'stun:stun.l.google.com:19302' }]);
  const filesRef = useRef(files);
  filesRef.current = files;
  const senderPeersRef = useRef(new Map()); // receiverId -> { pc, dc, cancelled }
  const rxPeerRef = useRef(null);
  const rxBuffersRef = useRef({ fileIndex: 0, chunks: [], fileBytes: 0, totalReceived: 0, doneCount: 0 });
  const rxFilesRef = useRef([]);
  const videoRef = useRef(null);
  const scanStreamRef = useRef(null);

  const isReceiver = tab === 'receive' && Boolean(activeShareId);

  useEffect(() => {
    fetch(`${apiBase}/api/share/ice`)
      .then(r => r.json())
      .then(d => { if (Array.isArray(d.iceServers)) iceRef.current = d.iceServers; })
      .catch(() => {});
  }, [apiBase]);

  useEffect(() => {
    if (!expiresAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [expiresAt]);

  // Load room info for receiver
  useEffect(() => {
    if (!activeShareId) return;
    fetch(`${apiBase}/api/share/${activeShareId}`)
      .then(async r => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'Share link not found.');
        setRoomInfo(d);
        setExpiresAt(d.expiresAt);
        const totalSize = d.files.reduce((a, f) => a + f.size, 0);
        setRxProgress(p => ({ ...p, totalSize }));
        rxFilesRef.current = d.files;
      })
      .catch(e => {
        setRxError(e.message);
        setRxStatus('expired');
      });
  }, [apiBase, activeShareId]);

  useEffect(() => {
    return () => {
      wsRef.current?.close();
      for (const p of senderPeersRef.current.values()) {
        p.cancelled = true;
        p.dc?.close();
        p.pc?.close();
      }
      rxPeerRef.current?.close();
      scanStreamRef.current?.getTracks().forEach(t => t.stop());
    };
  }, []);

  const shareUrl = shareId && !isReceiver ? `${window.location.origin}/?share=${shareId}` : '';

  useEffect(() => {
    if (!shareUrl) { setQrDataUrl(''); return; }
    QRCode.toDataURL(shareUrl, { width: 190, margin: 1, color: { dark: '#111216', light: '#ffffff' } })
      .then(setQrDataUrl)
      .catch(() => {});
  }, [shareUrl]);

  const stopScanner = () => {
    scanStreamRef.current?.getTracks().forEach(t => t.stop());
    scanStreamRef.current = null;
    setScanning(false);
  };

  const extractShareId = raw => {
    const val = String(raw || '').trim();
    if (!val) return '';
    try { return new URL(val).searchParams.get('share') || val; } catch { return val; }
  };

  const connectWithId = raw => {
    const sid = extractShareId(raw);
    if (!sid) { setScanError('Enter or scan a valid share link or code.'); return; }
    stopScanner();
    setScanError('');
    setRxError('');
    setRxStatus('idle');
    setReceivedFiles([]);
    setActiveShareId(sid);
    setShareId(sid);
    setTab('receive');
    window.history.replaceState({}, '', `/?share=${sid}`);
  };

  const startScanner = async () => {
    setScanError('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setScanError('Camera access requires HTTPS (or localhost). Paste the share link below instead.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
      scanStreamRef.current = stream;
      setScanning(true);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      requestAnimationFrame(() => {
        if (videoRef.current) videoRef.current.srcObject = stream;
      });
      const tick = () => {
        if (!scanStreamRef.current || !videoRef.current) return;
        const v = videoRef.current;
        if (v.readyState >= 2 && v.videoWidth > 0) {
          canvas.width = v.videoWidth;
          canvas.height = v.videoHeight;
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
          if (code?.data) {
            const sid = extractShareId(code.data);
            if (sid) { connectWithId(sid); return; }
          }
        }
        if (scanStreamRef.current) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    } catch {
      setScanError('Camera access was denied or unavailable.');
    }
  };

  const remainingText = useMemo(() => {
    if (!expiresAt) return '';
    const left = Math.max(0, Math.floor((expiresAt - now) / 1000));
    const m = Math.floor(left / 60);
    const s = left % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }, [expiresAt, now]);

  // -------- SENDER LOGIC --------
  const startSenderPeer = async (receiverId, sid, sToken) => {
    const prev = senderPeersRef.current.get(receiverId);
    if (prev) { prev.cancelled = true; prev.dc?.close(); prev.pc?.close(); }

    const pc = new RTCPeerConnection({ iceServers: iceRef.current });
    const dc = pc.createDataChannel('sa-share', { ordered: true });
    const state = { pc, dc, cancelled: false };
    senderPeersRef.current.set(receiverId, state);

    const updatePeer = patch => setApprovedPeers(list => list.map(p => p.receiverId === receiverId ? { ...p, ...patch } : p));

    pc.onicecandidate = e => {
      if (e.candidate && wsRef.current?.readyState === 1) {
        wsRef.current.send(JSON.stringify({ type: 'signal', shareId: sid, senderToken: sToken, targetId: receiverId, payload: { candidate: e.candidate } }));
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') updatePeer({ status: 'Connected' });
      if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') updatePeer({ status: 'Paused (waiting)' });
    };

    dc.bufferedAmountLowThreshold = 512 * 1024;

    const sendFilesFrom = async (startIdx, startOffset) => {
      const list = filesRef.current;
      const totalBytes = list.reduce((a, f) => a + f.size, 0) || 1;
      let sentTotal = list.slice(0, startIdx).reduce((a, f) => a + f.size, 0) + startOffset;
      let lastUi = 0;
      updatePeer({ status: 'Sending...', progress: Math.min(99, Math.round((sentTotal / totalBytes) * 100)) });

      for (let i = startIdx; i < list.length; i++) {
        if (state.cancelled || dc.readyState !== 'open') return;
        const file = list[i];
        let offset = i === startIdx ? startOffset : 0;
        if (offset === 0) {
          dc.send(JSON.stringify({ type: 'file-meta', index: i, name: file.name, size: file.size, mime: file.type }));
        }
        while (offset < file.size) {
          if (state.cancelled || dc.readyState !== 'open') return;
          while (dc.bufferedAmount > 4 * 1024 * 1024) {
            if (state.cancelled || dc.readyState !== 'open') return;
            await new Promise(res => {
              const onLow = () => { dc.removeEventListener('bufferedamountlow', onLow); res(); };
              dc.addEventListener('bufferedamountlow', onLow);
              setTimeout(() => { dc.removeEventListener('bufferedamountlow', onLow); res(); }, 25);
            });
          }
          const slice = file.slice(offset, offset + CHUNK_SIZE);
          const buf = await slice.arrayBuffer();
          if (state.cancelled || dc.readyState !== 'open') return;
          dc.send(buf);
          offset += buf.byteLength;
          sentTotal += buf.byteLength;
          const nowTs = Date.now();
          if (nowTs - lastUi > 150) {
            lastUi = nowTs;
            updatePeer({ status: 'Sending...', progress: Math.min(99, Math.round(((sentTotal - dc.bufferedAmount) / totalBytes) * 100)) });
          }
        }
        dc.send(JSON.stringify({ type: 'file-end', index: i }));
      }
      dc.send(JSON.stringify({ type: 'all-done' }));
      updatePeer({ status: 'Finalizing transfer...', progress: 99 });
    };

    dc.onmessage = e => {
      if (typeof e.data !== 'string') return;
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'resume-state') {
          sendFilesFrom(m.fileIndex || 0, m.offset || 0);
        } else if (m.type === 'ack-progress') {
          const totalBytes = filesRef.current.reduce((a, f) => a + f.size, 0) || 1;
          updatePeer({ status: 'Sending...', progress: Math.min(99, Math.round((m.totalReceived / totalBytes) * 100)) });
        } else if (m.type === 'ack-done') {
          updatePeer({ status: 'Completed', progress: 100 });
        }
      } catch {}
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsRef.current?.send(JSON.stringify({
      type: 'signal', shareId: sid, senderToken: sToken, targetId: receiverId, payload: { sdp: pc.localDescription }
    }));
  };

  const connectSenderWs = (sid, sToken, fileList) => {
    wsRef.current?.close();
    const ws = new WebSocket(getWsUrl(apiBase));
    wsRef.current = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'sender_join',
        shareId: sid,
        senderToken: sToken,
        files: fileList.map(f => ({ name: f.name, size: f.size, type: f.type }))
      }));
    };
    ws.onmessage = async ev => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'sender_ready') {
        setPendingRequests(msg.pending || []);
        setApprovedPeers((msg.approved || []).map(p => ({ ...p, status: p.online ? 'Reconnecting...' : 'Offline', progress: 0 })));
      } else if (msg.type === 'access_request') {
        setPendingRequests(prev => prev.some(r => r.receiverId === msg.receiverId) ? prev : [...prev, msg]);
      } else if (msg.type === 'receiver_approved' || msg.type === 'receiver_reconnected') {
        setApprovedPeers(prev => {
          const exists = prev.some(p => p.receiverId === msg.receiverId);
          return exists
            ? prev.map(p => p.receiverId === msg.receiverId ? { ...p, status: 'Connecting...' } : p)
            : [...prev, { receiverId: msg.receiverId, deviceName: msg.deviceName, status: 'Connecting...', progress: 0 }];
        });
        await startSenderPeer(msg.receiverId, sid, sToken);
      } else if (msg.type === 'receiver_offline') {
        setApprovedPeers(prev => prev.map(p => p.receiverId === msg.receiverId ? { ...p, status: 'Paused (receiver offline)' } : p));
      } else if (msg.type === 'signal') {
        const peer = senderPeersRef.current.get(msg.fromId);
        if (!peer) return;
        if (msg.payload?.sdp) await peer.pc.setRemoteDescription(new RTCSessionDescription(msg.payload.sdp));
        if (msg.payload?.candidate) await peer.pc.addIceCandidate(new RTCIceCandidate(msg.payload.candidate)).catch(() => {});
      }
    };
  };

  const createShareLink = async () => {
    if (!files.length) return;
    setSenderConnecting(true);
    try {
      const r = await fetch(`${apiBase}/api/share/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: files.map(f => ({ name: f.name, size: f.size, type: f.type })) })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not create share link.');
      setShareId(d.shareId);
      setSenderToken(d.senderToken);
      setExpiresAt(d.expiresAt);
      connectSenderWs(d.shareId, d.senderToken, files);
    } catch (e) {
      setRxError(e.message);
    } finally {
      setSenderConnecting(false);
    }
  };

  const decideRequest = (receiverId, accept) => {
    wsRef.current?.send(JSON.stringify({ type: 'sender_decision', shareId, senderToken, receiverId, accept }));
    setPendingRequests(prev => prev.filter(r => r.receiverId !== receiverId));
  };

  const revokePeer = receiverId => {
    wsRef.current?.send(JSON.stringify({ type: 'sender_revoke', shareId, senderToken, receiverId }));
    const peer = senderPeersRef.current.get(receiverId);
    if (peer) { peer.cancelled = true; peer.dc?.close(); peer.pc?.close(); senderPeersRef.current.delete(receiverId); }
    setApprovedPeers(prev => prev.filter(p => p.receiverId !== receiverId));
  };

  const stopSharing = () => {
    if (shareId && senderToken) {
      wsRef.current?.send(JSON.stringify({ type: 'sender_close', shareId, senderToken }));
    }
    wsRef.current?.close();
    for (const p of senderPeersRef.current.values()) { p.cancelled = true; p.dc?.close(); p.pc?.close(); }
    senderPeersRef.current.clear();
    setShareId('');
    setSenderToken('');
    setExpiresAt(null);
    setPendingRequests([]);
    setApprovedPeers([]);
  };

  // -------- RECEIVER LOGIC --------
  const setupReceiverPeer = (ws, sid) => {
    rxPeerRef.current?.close();
    const pc = new RTCPeerConnection({ iceServers: iceRef.current });
    rxPeerRef.current = pc;

    pc.onicecandidate = e => {
      if (e.candidate && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'signal', shareId: sid, payload: { candidate: e.candidate } }));
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        setRxStatus(s => s === 'done' ? 'done' : 'paused');
      }
    };

    pc.ondatachannel = ev => {
      const dc = ev.channel;
      let lastRxUi = 0;
      let lastAck = 0;
      dc.onopen = () => {
        setRxStatus('transferring');
        const b = rxBuffersRef.current;
        dc.send(JSON.stringify({ type: 'resume-state', fileIndex: b.doneCount, offset: b.fileBytes }));
      };
      dc.onmessage = msgEv => {
        const b = rxBuffersRef.current;
        if (typeof msgEv.data === 'string') {
          const m = JSON.parse(msgEv.data);
          if (m.type === 'file-meta') {
            b.fileIndex = m.index;
            b.chunks = [];
            b.fileBytes = 0;
          } else if (m.type === 'file-end') {
            const meta = rxFilesRef.current[m.index] || { name: `file-${m.index}`, type: 'application/octet-stream' };
            const blob = new Blob(b.chunks, { type: meta.type || 'application/octet-stream' });
            const url = URL.createObjectURL(blob);
            setReceivedFiles(prev => {
              if (prev.some(f => f.index === m.index)) return prev;
              return [...prev, { index: m.index, name: meta.name, size: blob.size, type: meta.type, blob, url }];
            });
            b.chunks = [];
            b.fileBytes = 0;
            b.doneCount = m.index + 1;
            setRxProgress(p => ({ ...p, fileIndex: b.fileIndex, fileBytes: 0, totalReceived: b.totalReceived }));
          } else if (m.type === 'all-done') {
            setRxProgress(p => ({ ...p, totalReceived: b.totalReceived }));
            setRxStatus('done');
            if (dc.readyState === 'open') dc.send(JSON.stringify({ type: 'ack-done' }));
          }
        } else {
          b.chunks.push(msgEv.data);
          b.fileBytes += msgEv.data.byteLength;
          b.totalReceived += msgEv.data.byteLength;
          const nowTs = Date.now();
          if (nowTs - lastRxUi > 120) {
            lastRxUi = nowTs;
            setRxProgress(p => ({ ...p, fileIndex: b.fileIndex, fileBytes: b.fileBytes, totalReceived: b.totalReceived }));
          }
          if (nowTs - lastAck > 250 && dc.readyState === 'open') {
            lastAck = nowTs;
            dc.send(JSON.stringify({ type: 'ack-progress', totalReceived: b.totalReceived }));
          }
        }
      };
    };
    return pc;
  };

  const requestAccess = () => {
    setRxError('');
    setRxStatus('pending');
    const savedToken = sessionStorage.getItem(`sa-share-tok-${activeShareId}`) || undefined;
    wsRef.current?.close();
    const ws = new WebSocket(getWsUrl(apiBase));
    wsRef.current = ws;
    let pc = null;

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'receiver_request',
        shareId: activeShareId,
        deviceName: deviceName.trim() || 'My Device',
        receiverToken: savedToken
      }));
    };

    ws.onmessage = async ev => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'request_pending') setRxStatus('pending');
      else if (msg.type === 'approved') {
        if (msg.receiverToken) sessionStorage.setItem(`sa-share-tok-${activeShareId}`, msg.receiverToken);
        if (Array.isArray(msg.files)) rxFilesRef.current = msg.files;
        setRxStatus(msg.senderOnline ? 'approved' : 'paused');
        pc = setupReceiverPeer(ws, activeShareId);
      } else if (msg.type === 'rejected') setRxStatus('rejected');
      else if (msg.type === 'revoked') { sessionStorage.removeItem(`sa-share-tok-${activeShareId}`); setRxStatus('revoked'); pc?.close(); }
      else if (msg.type === 'share_closed' || msg.type === 'share_expired') { setRxStatus('expired'); pc?.close(); }
      else if (msg.type === 'sender_offline') setRxStatus(s => s === 'done' ? 'done' : 'paused');
      else if (msg.type === 'sender_online') setRxStatus(s => s === 'done' ? 'done' : 'approved');
      else if (msg.type === 'signal') {
        if (!pc) pc = setupReceiverPeer(ws, activeShareId);
        if (msg.payload?.sdp) {
          await pc.setRemoteDescription(new RTCSessionDescription(msg.payload.sdp));
          if (msg.payload.sdp.type === 'offer') {
            const ans = await pc.createAnswer();
            await pc.setLocalDescription(ans);
            ws.send(JSON.stringify({ type: 'signal', shareId: activeShareId, payload: { sdp: pc.localDescription } }));
          }
        }
        if (msg.payload?.candidate) await pc.addIceCandidate(new RTCIceCandidate(msg.payload.candidate)).catch(() => {});
      } else if (msg.type === 'error') {
        setRxError(msg.error);
        setRxStatus('error');
      }
    };

    ws.onclose = () => {
      setRxStatus(s => (s === 'transferring' || s === 'approved') ? 'paused' : s);
    };
  };

  const downloadZip = async () => {
    if (!receivedFiles.length) return;
    setZipping(true);
    try {
      const zip = new JSZip();
      for (const f of receivedFiles) zip.file(f.name, f.blob);
      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sa-share-${activeShareId}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } finally {
      setZipping(false);
    }
  };

  if (isReceiver) {
    const pct = rxProgress.totalSize ? Math.min(100, Math.round((rxProgress.totalReceived / rxProgress.totalSize) * 100)) : 0;
    return (
      <div className="download-card share-card">
        <div className="card-top">
          <div><span className="step-label">SA SHARE · RECEIVER</span><h2>Receive shared files</h2></div>
          <button className="reset-btn" onClick={onBack}><X size={14}/> Back</button>
        </div>

        {roomInfo && (
          <div className="share-meta-bar">
            <span><FileText size={14}/> {roomInfo.files.length} file(s) · {formatBytes(rxProgress.totalSize)}</span>
            <span><Clock3 size={14}/> Expires in {remainingText}</span>
          </div>
        )}

        {rxStatus === 'idle' && roomInfo && (
          <div className="share-join-box">
            <label className="share-label">Your device name
              <input className="share-input" value={deviceName} onChange={e => setDeviceName(e.target.value)} placeholder="e.g. Aman's Phone"/>
            </label>
            <button className="primary-btn" onClick={requestAccess}><ShieldCheck size={17}/> Request Access</button>
          </div>
        )}

        {rxStatus === 'pending' && <div className="share-banner"><RefreshCw className="spin" size={16}/> Waiting for sender approval...</div>}
        {rxStatus === 'approved' && <div className="share-banner ok"><Wifi size={16}/> Approved! Establishing direct WebRTC connection...</div>}
        {rxStatus === 'paused' && (
          <div className="share-banner warn">
            <PauseCircle size={16}/> Paused — waiting for sender to reconnect...
            <button className="paste-btn" onClick={requestAccess}>Retry</button>
          </div>
        )}
        {(rxStatus === 'rejected' || rxStatus === 'revoked' || rxStatus === 'expired' || rxStatus === 'error') && (
          <div className="error"><ShieldAlert size={16}/> {rxError || (rxStatus === 'rejected' ? 'Sender rejected your request.' : rxStatus === 'revoked' ? 'Sender revoked your access.' : 'This share link has expired or closed.')}</div>
        )}

        {(rxStatus === 'transferring' || rxStatus === 'paused' || rxStatus === 'done') && (
          <div className="share-progress-box">
            <div className="share-progress-head">
              <span>{rxStatus === 'done' ? 'Transfer complete' : rxStatus === 'paused' ? 'Transfer paused' : 'Receiving directly (P2P)...'}</span>
              <b>{pct}%</b>
            </div>
            <div className="progress-track"><div className="progress-fill" style={{ width: `${Math.max(4, pct)}%` }}/></div>
          </div>
        )}

        {receivedFiles.length > 0 && (
          <div className="share-file-list">
            {receivedFiles.map(f => (
              <div key={f.index} className="share-file-row">
                <div><b>{f.name}</b><small>{formatBytes(f.size)}</small></div>
                <a className="paste-btn" href={f.url} download={f.name}><Download size={14}/> Save</a>
              </div>
            ))}
            {receivedFiles.length > 1 && (
              <button className="primary-btn" onClick={downloadZip} disabled={zipping}>
                <Archive size={17}/> {zipping ? 'Creating ZIP...' : `Download All (${receivedFiles.length} files) as ZIP`}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="download-card share-card">
      <div className="card-top">
        <div><span className="step-label">SA SHARE</span><h2>{tab === 'send' ? 'Share files device-to-device' : 'Receive from sender'}</h2></div>
        <button className="reset-btn" onClick={() => { stopScanner(); onBack(); }}><X size={14}/> Downloader</button>
      </div>
      <div className="share-tabs">
        <button className={tab === 'send' ? 'quality-pill selected' : 'quality-pill'} onClick={() => { stopScanner(); setTab('send'); }}>Send Files</button>
        <button className={tab === 'receive' ? 'quality-pill selected' : 'quality-pill'} onClick={() => setTab('receive')}>Receive / Scan QR</button>
      </div>

      {tab === 'receive' ? (
        <div className="share-join-box">
          <button className="primary-btn" onClick={scanning ? stopScanner : startScanner}>
            <ScanLine size={18}/> {scanning ? 'Stop Camera Scanner' : 'Scan Sender QR Code'}
          </button>
          {scanning && (
            <div className="qr-scanner-box">
              <video ref={videoRef} autoPlay playsInline muted/>
              <small>Point your camera at the sender&apos;s QR code to connect</small>
            </div>
          )}
          {scanError && <div className="error"><ShieldAlert size={16}/> {scanError}</div>}
          <div className="url-box">
            <input value={joinInput} onChange={e => setJoinInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && connectWithId(joinInput)} placeholder="Or paste share link / code"/>
            <button className="paste-btn" onClick={() => connectWithId(joinInput)}>Connect</button>
          </div>
        </div>
      ) : !shareId ? (
        <>
          <label className="share-dropzone">
            <input type="file" multiple hidden onChange={e => setFiles(Array.from(e.target.files || []))}/>
            <FolderUp size={26}/>
            <b>{files.length ? `${files.length} file(s) selected (${formatBytes(files.reduce((a, f) => a + f.size, 0))})` : 'Click to select one or multiple files'}</b>
            <small>Photos, videos, audio, documents · No cloud upload</small>
          </label>
          {files.length > 0 && (
            <div className="share-file-list">
              {files.map((f, idx) => (
                <div key={`${f.name}-${idx}`} className="share-file-row">
                  <div><b>{f.name}</b><small>{formatBytes(f.size)}</small></div>
                  <button className="paste-btn" onClick={() => setFiles(prev => prev.filter((_, i) => i !== idx))}><Trash2 size={14}/></button>
                </div>
              ))}
            </div>
          )}
          <button className="primary-btn" onClick={createShareLink} disabled={!files.length || senderConnecting}>
            <Share2 size={17}/> {senderConnecting ? 'Generating link...' : 'Generate 1-Hour Share Link'}
          </button>
        </>
      ) : (
        <>
          <div className="share-meta-bar">
            <span><FileText size={14}/> {files.length} file(s)</span>
            <span><Clock3 size={14}/> Valid for {remainingText}</span>
          </div>
          <div className="url-box">
            <input readOnly value={shareUrl} aria-label="Share URL"/>
            <button className="paste-btn" onClick={async () => { await navigator.clipboard.writeText(shareUrl); setCopied(true); setTimeout(() => setCopied(false), 1800); }}>
              {copied ? <><Check size={14}/> Copied</> : <><Copy size={14}/> Copy</>}
            </button>
          </div>
          {qrDataUrl && (
            <div className="qr-box">
              <img src={qrDataUrl} alt="Share QR code"/>
              <span><QrCode size={14}/> Scan with phone camera to open & request access</span>
            </div>
          )}

          {pendingRequests.map(req => (
            <div key={req.receiverId} className="share-popup">
              <div>
                <span className="step-label">INCOMING REQUEST</span>
                <b>{req.deviceName} wants to receive your files</b>
              </div>
              <div className="share-popup-actions">
                <button className="quality-pill selected" onClick={() => decideRequest(req.receiverId, true)}>Accept</button>
                <button className="quality-pill" onClick={() => decideRequest(req.receiverId, false)}>Reject</button>
              </div>
            </div>
          ))}

          {approvedPeers.length > 0 && (
            <div className="share-file-list">
              <span className="step-label">CONNECTED RECEIVERS</span>
              {approvedPeers.map(p => (
                <div key={p.receiverId} className="share-file-row">
                  <div><b>{p.deviceName}</b><small>{p.status} · {p.progress || 0}%</small></div>
                  <button className="paste-btn" onClick={() => revokePeer(p.receiverId)}><X size={14}/> Revoke</button>
                </div>
              ))}
            </div>
          )}

          <button className="reset-btn share-stop-btn" onClick={stopSharing}><Trash2 size={14}/> Stop Sharing & Expire Link</button>
        </>
      )}
    </div>
  );
}
