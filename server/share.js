import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const SHARE_TTL_MS = 60 * 60 * 1000; // 1 hour
const shares = new Map();

function getIceServers() {
  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  if (process.env.TURN_URLS) {
    servers.push({
      urls: process.env.TURN_URLS.split(',').map(s => s.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined
    });
  }
  return servers;
}

function sendJson(ws, data) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(data));
}

function getActiveShare(shareId) {
  const room = shares.get(shareId);
  if (!room) return null;
  if (Date.now() > room.expiresAt) {
    for (const r of room.receivers.values()) sendJson(r.ws, { type: 'share_expired' });
    sendJson(room.senderWs, { type: 'share_expired' });
    shares.delete(shareId);
    return null;
  }
  return room;
}

setInterval(() => {
  for (const id of shares.keys()) getActiveShare(id);
}, 60_000).unref();

export function attachShareSignaling(app, server) {
  app.get('/api/share/ice', (_req, res) => {
    res.json({ iceServers: getIceServers() });
  });

  app.post('/api/share/create', (req, res) => {
    const rawFiles = Array.isArray(req.body?.files) ? req.body.files : [];
    if (!rawFiles.length) return res.status(400).json({ error: 'Select at least one file to share.' });
    const files = rawFiles.slice(0, 100).map(f => ({
      name: String(f?.name || 'file').slice(0, 255),
      size: Math.max(0, Number(f?.size) || 0),
      type: String(f?.type || 'application/octet-stream').slice(0, 120)
    }));
    const shareId = crypto.randomBytes(6).toString('base64url');
    const senderToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + SHARE_TTL_MS;
    shares.set(shareId, {
      shareId,
      senderToken,
      files,
      expiresAt,
      senderWs: null,
      receivers: new Map()
    });
    res.json({ shareId, senderToken, expiresAt, files });
  });

  app.get('/api/share/:shareId', (req, res) => {
    const room = getActiveShare(req.params.shareId);
    if (!room) return res.status(404).json({ error: 'This share link has expired or does not exist.' });
    res.json({
      ok: true,
      shareId: room.shareId,
      files: room.files,
      expiresAt: room.expiresAt,
      senderOnline: Boolean(room.senderWs && room.senderWs.readyState === 1)
    });
  });

  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', ws => {
    let role = null;
    let roomId = null;
    let peerId = null;

    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      const room = getActiveShare(msg.shareId);
      if (!room) {
        sendJson(ws, { type: 'error', error: 'Share link expired or not found.' });
        return;
      }

      if (msg.type === 'sender_join') {
        if (msg.senderToken !== room.senderToken) {
          sendJson(ws, { type: 'error', error: 'Unauthorized sender token.' });
          return;
        }
        role = 'sender';
        roomId = room.shareId;
        room.senderWs = ws;
        if (Array.isArray(msg.files) && msg.files.length) {
          room.files = msg.files.slice(0, 100).map(f => ({
            name: String(f?.name || 'file').slice(0, 255),
            size: Math.max(0, Number(f?.size) || 0),
            type: String(f?.type || 'application/octet-stream').slice(0, 120)
          }));
        }
        const pending = [];
        const approved = [];
        for (const r of room.receivers.values()) {
          if (r.status === 'pending') pending.push({ receiverId: r.receiverId, deviceName: r.deviceName, requestedAt: r.requestedAt });
          if (r.status === 'approved') {
            approved.push({ receiverId: r.receiverId, deviceName: r.deviceName, online: Boolean(r.ws && r.ws.readyState === 1) });
            sendJson(r.ws, { type: 'sender_online' });
          }
        }
        sendJson(ws, { type: 'sender_ready', expiresAt: room.expiresAt, pending, approved });
        return;
      }

      if (msg.type === 'receiver_request') {
        role = 'receiver';
        roomId = room.shareId;
        const deviceName = String(msg.deviceName || 'Unknown device').trim().slice(0, 60) || 'Unknown device';

        if (msg.receiverToken) {
          const existing = [...room.receivers.values()].find(r => r.receiverToken === msg.receiverToken && r.status === 'approved');
          if (existing) {
            peerId = existing.receiverId;
            existing.ws = ws;
            existing.deviceName = deviceName;
            sendJson(ws, {
              type: 'approved',
              receiverId: existing.receiverId,
              receiverToken: existing.receiverToken,
              files: room.files,
              senderOnline: Boolean(room.senderWs && room.senderWs.readyState === 1)
            });
            sendJson(room.senderWs, { type: 'receiver_reconnected', receiverId: existing.receiverId, deviceName });
            return;
          }
        }

        const receiverId = crypto.randomBytes(8).toString('hex');
        peerId = receiverId;
        const rec = {
          receiverId,
          deviceName,
          status: 'pending',
          receiverToken: null,
          requestedAt: Date.now(),
          ws
        };
        room.receivers.set(receiverId, rec);
        sendJson(ws, { type: 'request_pending', receiverId });
        sendJson(room.senderWs, { type: 'access_request', receiverId, deviceName, requestedAt: rec.requestedAt });
        return;
      }

      if (msg.type === 'sender_decision') {
        if (msg.senderToken !== room.senderToken) return;
        const rec = room.receivers.get(msg.receiverId);
        if (!rec) return;
        if (msg.accept) {
          rec.status = 'approved';
          rec.receiverToken = crypto.randomBytes(20).toString('hex');
          sendJson(rec.ws, {
            type: 'approved',
            receiverId: rec.receiverId,
            receiverToken: rec.receiverToken,
            files: room.files,
            senderOnline: Boolean(room.senderWs && room.senderWs.readyState === 1)
          });
          sendJson(room.senderWs, { type: 'receiver_approved', receiverId: rec.receiverId, deviceName: rec.deviceName });
        } else {
          rec.status = 'rejected';
          sendJson(rec.ws, { type: 'rejected' });
          room.receivers.delete(rec.receiverId);
        }
        return;
      }

      if (msg.type === 'sender_revoke') {
        if (msg.senderToken !== room.senderToken) return;
        const rec = room.receivers.get(msg.receiverId);
        if (!rec) return;
        sendJson(rec.ws, { type: 'revoked' });
        rec.ws?.close();
        room.receivers.delete(msg.receiverId);
        return;
      }

      if (msg.type === 'sender_close') {
        if (msg.senderToken !== room.senderToken) return;
        for (const r of room.receivers.values()) {
          sendJson(r.ws, { type: 'share_closed' });
          r.ws?.close();
        }
        shares.delete(room.shareId);
        return;
      }

      if (msg.type === 'signal') {
        if (role === 'sender' && msg.senderToken === room.senderToken) {
          const rec = room.receivers.get(msg.targetId);
          if (rec && rec.status === 'approved') sendJson(rec.ws, { type: 'signal', fromId: 'sender', payload: msg.payload });
        } else if (role === 'receiver' && peerId) {
          const rec = room.receivers.get(peerId);
          if (rec && rec.status === 'approved') sendJson(room.senderWs, { type: 'signal', fromId: peerId, payload: msg.payload });
        }
      }
    });

    ws.on('close', () => {
      if (!roomId) return;
      const room = shares.get(roomId);
      if (!room) return;
      if (role === 'sender' && room.senderWs === ws) {
        room.senderWs = null;
        for (const r of room.receivers.values()) {
          if (r.status === 'approved') sendJson(r.ws, { type: 'sender_offline' });
        }
      } else if (role === 'receiver' && peerId) {
        const rec = room.receivers.get(peerId);
        if (rec && rec.ws === ws) {
          rec.ws = null;
          sendJson(room.senderWs, { type: 'receiver_offline', receiverId: peerId });
        }
      }
    });
  });
}
