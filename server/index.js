import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attachShareSignaling } from './share.js';

const app = express();
const PORT = process.env.PORT || 4000;
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(',').map(s => s.trim().replace(/\/+$/, '')) : true, exposedHeaders: ['Content-Disposition'] }));
app.use(express.json({ limit: '20kb' }));
app.use('/api', rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: true, legacyHeaders: false, skip: req => req.path.startsWith('/progress') }));

const ALLOWED_HOSTS = [
  'youtube.com', 'youtu.be', 'instagram.com', 'tiktok.com', 'facebook.com',
  'fb.watch', 'x.com', 'twitter.com', 'vimeo.com', 'reddit.com', 'redd.it',
  'pinterest.com', 'pin.it'
];
function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('Please enter a valid URL.'); }
  if (u.protocol !== 'https:') throw new Error('Only secure HTTPS links are supported.');
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const allowed = ALLOWED_HOSTS.some(d => host === d || host.endsWith(`.${d}`)) || /^([a-z0-9-]+\.)*pinterest\.[a-z.]+$/.test(host);
  if (!allowed) throw new Error('This source is not supported yet.');
  return u.toString();
}
function findBinary(name, envOverride) {
  if (envOverride && existsSync(envOverride)) return envOverride;
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const wingetRoot = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet');
    const linkCandidate = path.join(wingetRoot, 'Links', exe);
    if (existsSync(linkCandidate)) return linkCandidate;
    const packagesDir = path.join(wingetRoot, 'Packages');
    if (existsSync(packagesDir)) {
      const queue = [{ dir: packagesDir, depth: 0 }];
      while (queue.length) {
        const { dir, depth } = queue.shift();
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isFile() && entry.name.toLowerCase() === exe.toLowerCase()) return full;
          if (entry.isDirectory() && depth < 3) queue.push({ dir: full, depth: depth + 1 });
        }
      }
    }
    const pyRoot = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
    if (existsSync(pyRoot)) {
      let pyDirs = [];
      try { pyDirs = readdirSync(pyRoot, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { }
      for (const d of pyDirs) {
        const candidate = path.join(pyRoot, d.name, 'Scripts', exe);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return name;
}

const BINARIES = {
  'yt-dlp': findBinary('yt-dlp', process.env.YTDLP_PATH),
  ffmpeg: findBinary('ffmpeg', process.env.FFMPEG_PATH),
  demucs: findBinary('demucs', process.env.DEMUCS_PATH)
};
const EXTRA_PATH_DIRS = [...new Set(
  Object.values(BINARIES).filter(p => path.isAbsolute(p)).map(p => path.dirname(p))
)];
const CHILD_ENV = EXTRA_PATH_DIRS.length
  ? { ...process.env, PATH: `${EXTRA_PATH_DIRS.join(path.delimiter)}${path.delimiter}${process.env.PATH || ''}` }
  : process.env;

const jobs = new Map();

  function updateJob(jobId, patch) {
    if (!jobId) return;
    let entry = jobs.get(jobId);
    if (!entry) {
      entry = { data: { stage: 'Starting...', percent: 0, speed: '', eta: '', done: false }, clients: new Set() };
      jobs.set(jobId, entry);
    }
    const prev = entry.data;
    const next = { ...prev, ...patch };
    const changed = next.stage !== prev.stage || Math.round(next.percent) !== Math.round(prev.percent) || next.done !== prev.done || next.eta !== prev.eta;
    entry.data = next;
    if (!changed) return;
    const payload = `data: ${JSON.stringify(next)}\n\n`;
    for (const res of entry.clients) {
      res.write(payload);
      if (next.done) res.end();
    }
    if (next.done) entry.clients.clear();
  }

  function parseProgressLine(line, jobId, clipDuration = null) {
    const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+\S+\s+at\s+(\S+)\s+ETA\s+(\S+)/);
    if (m) {
      updateJob(jobId, { stage: 'Downloading', percent: Math.min(100, Number(m[1])), speed: m[2], eta: m[3] });
      return;
    }
    if (/\[youtube\]|\[Pinterest\]|\[info\]/i.test(line)) {
      const cur = jobs.get(jobId)?.data?.percent || 0;
      if (cur < 15) updateJob(jobId, { stage: 'Preparing stream...', percent: Math.min(15, cur + 5) });
      return;
    }
    const ff = line.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (ff && clipDuration > 0) {
      const t = Number(ff[1]) * 3600 + Number(ff[2]) * 60 + Number(ff[3]);
      const pct = Math.min(95, Math.max(20, Math.round((t / clipDuration) * 95)));
      updateJob(jobId, { stage: 'Downloading clip', percent: pct, speed: '', eta: '' });
      return;
    }
    if (/\[Merger\]|\[Fixup/i.test(line)) {
      updateJob(jobId, { stage: 'Merging audio & video...', percent: 99, speed: '', eta: '' });
    } else if (/\[ExtractAudio\]/i.test(line)) {
      updateJob(jobId, { stage: 'Extracting audio...', percent: 99, speed: '', eta: '' });
    }
  }

  function run(command, args, timeoutMs = 120_000, { onLine, signal } = {}) {
    const resolved = BINARIES[command] || command;
    return new Promise((resolve, reject) => {
      const child = spawn(resolved, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: CHILD_ENV });
      let stdout = '', stderr = '', lineBuf = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      const onAbort = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', onAbort, { once: true });
      const feedLines = chunk => {
        if (!onLine) return;
        lineBuf += chunk.toString();
        const parts = lineBuf.split(/\r?\n|\r/);
        lineBuf = parts.pop() || '';
        for (const p of parts) if (p.trim()) onLine(p);
      };
      child.stdout.on('data', d => { stdout += d.toString(); feedLines(d); });
      child.stderr.on('data', d => { stderr += d.toString(); feedLines(d); });
      child.on('error', err => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(err); });
      child.on('close', code => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolve(stdout.trim());
        else reject(new Error(stderr.slice(-1200) || `Process exited with code ${code}`));
      });
    });
  }
  const safeTitle = s => String(s || 'media').replace(/[\\/:*?"<>|\u0000-\u001F]/g, '').slice(0, 90) || 'media';

  function parseTimeInput(val) {
    if (val === '' || val == null) return null;
    if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? val : NaN;
    const s = String(val).trim();
    if (!s) return null;
    if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
    if (/^\d{1,3}(?::\d{1,2}){1,2}(?:\.\d+)?$/.test(s)) {
      const parts = s.split(':').map(Number);
      if (parts.length === 2) {
        const [m, sec] = parts;
        return sec < 60 ? m * 60 + sec : NaN;
      }
      const [h, m, sec] = parts;
      return m < 60 && sec < 60 ? h * 3600 + m * 60 + sec : NaN;
    }
    return NaN;
  }

  app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'SA DOWNLOADER' }));
  app.get('/api/progress/:jobId', (req, res) => {
    res.json(jobs.get(req.params.jobId)?.data || { stage: 'Starting...', percent: 0, speed: '', eta: '' });
  });
  app.get('/api/progress-stream/:jobId', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    const { jobId } = req.params;
    let entry = jobs.get(jobId);
    if (!entry) {
      entry = { data: { stage: 'Starting...', percent: 0, speed: '', eta: '', done: false }, clients: new Set() };
      jobs.set(jobId, entry);
    }
    res.write(`data: ${JSON.stringify(entry.data)}\n\n`);
    if (entry.data.done) return res.end();
    entry.clients.add(res);
    req.on('close', () => entry.clients.delete(res));
  });
  const infoCache = new Map();

  function isYouTubeUrl(raw) {
    try {
      const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
      return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
    } catch { return false; }
  }

  async function fastYouTubeInfo(url) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
      const [oeRes, htmlRes] = await Promise.all([
        fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, { signal: ac.signal }),
        fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: ac.signal }).catch(() => null)
      ]);
      if (!oeRes.ok) return null;
      const oe = await oeRes.json();
      let duration = null;
      if (htmlRes?.ok) {
        const html = await htmlRes.text();
        const m = html.match(/"lengthSeconds":"(\d+)"/);
        if (m) duration = Number(m[1]);
      }
      return {
        title: oe.title || 'Untitled media',
        thumbnail: oe.thumbnail_url || null,
        duration,
        uploader: oe.author_name || '',
        source: 'Youtube',
        formats: { video: true, audio: true }
      };
    } catch { return null; }
    finally { clearTimeout(timer); }
  }

  app.post('/api/info', async (req, res) => {
    const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId.slice(0, 64) : '';
    try {
      updateJob(jobId, { stage: 'Validating link...', percent: 15, done: false });
      const url = validateUrl(req.body?.url);
      const cached = infoCache.get(url);
      if (cached && cached.expires > Date.now()) {
        updateJob(jobId, { stage: 'Ready', percent: 100, done: true });
        setTimeout(() => jobs.delete(jobId), 15_000);
        return res.json(cached.data);
      }
      updateJob(jobId, { stage: 'Fetching media...', percent: 45 });
      let info = isYouTubeUrl(url) ? await fastYouTubeInfo(url) : null;
      if (!info) {
        updateJob(jobId, { stage: 'Extracting info...', percent: 65 });
        const raw = await run('yt-dlp', ['--no-warnings', '--no-playlist', '--flat-playlist', '--dump-single-json', url]);
        const data = JSON.parse(raw);
        info = { title: data.title || 'Untitled media', thumbnail: data.thumbnail || null, duration: data.duration || null, uploader: data.uploader || data.channel || '', source: data.extractor_key || data.extractor || 'Media source', formats: { video: true, audio: true } };
      }
      updateJob(jobId, { stage: 'Ready', percent: 100, done: true });
      if (jobId) setTimeout(() => jobs.delete(jobId), 15_000);
      infoCache.set(url, { data: info, expires: Date.now() + 10 * 60_000 });
      res.json(info);
  } catch (err) {
    updateJob(jobId, { stage: 'Failed', percent: 0, done: true });
    if (jobId) setTimeout(() => jobs.delete(jobId), 5_000);
    res.status(400).json({ error: friendly(err) });
  }
});
app.post('/api/download', async (req, res) => {
  let dir;
  const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId.slice(0, 64) : '';
  updateJob(jobId, { stage: 'Starting download...', percent: 0, speed: '', eta: '', done: false });
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  try {
    const url = validateUrl(req.body?.url);
    const mode = ['video', 'audio'].includes(req.body?.mode) ? req.body.mode : 'video';
    const quality = ['480', '720', '1080', 'best'].includes(String(req.body?.quality)) ? String(req.body.quality) : '720';
    const audioType = ['normal', 'vocals', 'music', 'vocals-ai', 'music-ai'].includes(req.body?.audioType) ? req.body.audioType : 'normal';
    const start = parseTimeInput(req.body?.start);
    const end = parseTimeInput(req.body?.end);
    if ((start !== null && (!Number.isFinite(start) || start < 0)) || (end !== null && (!Number.isFinite(end) || end <= 0))) throw new Error('Enter valid trim times (e.g. 12:35 or seconds).');
    if (start !== null && end !== null && end <= start) throw new Error('End time must be after start time.');
    if ((start !== null || end !== null) && end === null) throw new Error('Add an end time when trimming.');
    if (end !== null && end - (start || 0) > 3600) throw new Error('Trimmed clips are limited to 60 minutes.');

    dir = await mkdtemp(path.join(os.tmpdir(), 'sa-downloader-'));
    const template = path.join(dir, '%(title).80s.%(ext)s');
    const args = ['--no-warnings', '--no-playlist', '--newline', '--concurrent-fragments', '8', '--restrict-filenames', '-o', template];
    const hCap = quality === 'best' ? '' : `[height<=${quality}]`;
    if (mode === 'audio') {
      if (audioType === 'normal') args.push('-x', '--audio-format', 'mp3', '--audio-quality', '4');
      else args.push('-f', 'ba[ext=m4a]/ba');
    } else {
      args.push('-f', `bv*${hCap}[ext=mp4]+ba[ext=m4a]/b${hCap}[ext=mp4]/bv*${hCap}+ba/b`, '--merge-output-format', 'mp4');
    }
    const clipDuration = end !== null ? (end - (start || 0)) : null;
    if (end !== null) {
      const seek = start || 0;
      args.push('--download-sections', `*${seek}-${end}`);
    }
    args.push(url);
    await run('yt-dlp', args, 20 * 60_000, { onLine: line => parseProgressLine(line, jobId, clipDuration), signal: ac.signal });
    let files = await readdir(dir);
    let output = files.find(f => mode === 'audio' ? /\.(mp3|m4a|webm|opus|ogg|wav|aac)$/i.test(f) : /\.(mp4|mkv|webm|mov)$/i.test(f));
    if (!output) throw new Error('The source did not provide a downloadable file.');
    const baseName = path.parse(output).name;

    if (mode === 'audio' && audioType !== 'normal') {
      const isVocals = audioType.startsWith('vocals');
      const useDemucs = audioType.endsWith('-ai') && path.isAbsolute(BINARIES.demucs);
      if (useDemucs) {
        const label = isVocals ? 'Isolating vocals (AI Studio)' : 'Separating music (AI Studio)';
        updateJob(jobId, { stage: label, percent: 5, speed: '', eta: '' });
        const input = path.join(dir, output);
        const demucsOut = path.join(dir, 'demucs_out');
        await run('demucs', ['--two-stems=vocals', '-n', 'htdemucs', '--segment', '7', '--mp3', '--mp3-bitrate', '192', '-o', demucsOut, input], 20 * 60_000, {
          signal: ac.signal,
          onLine: line => {
            const pm = line.match(/(\d+)%\|/);
            if (pm) updateJob(jobId, { stage: label, percent: Math.min(99, Number(pm[1])) });
          }
        });
        const stemDir = path.join(demucsOut, 'htdemucs', baseName);
        const stemFile = isVocals ? 'vocals.mp3' : 'no_vocals.mp3';
        output = path.relative(dir, path.join(stemDir, stemFile));
      } else {
        updateJob(jobId, { stage: isVocals ? 'Isolating vocals...' : 'Separating music...', percent: 99, speed: '', eta: '' });
        const input = path.join(dir, output);
        const separated = path.join(dir, `separated-${audioType}.mp3`);
        const af = isVocals
          ? 'pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1,highpass=f=150,lowpass=f=6500'
          : 'pan=stereo|c0=c0-c1|c1=c1-c0';
        await run('ffmpeg', ['-y', '-i', input, '-af', af, '-codec:a', 'libmp3lame', '-q:a', '4', separated], 10 * 60_000, { signal: ac.signal });
        output = path.basename(separated);
      }
    }

    updateJob(jobId, { stage: 'Sending file...', percent: 100, done: true });
    const filePath = path.join(dir, output);
    const fileStat = await stat(filePath);
    const suffix = mode === 'audio' && audioType !== 'normal' ? `-${audioType}` : '';
    const downloadName = `${safeTitle(baseName)}${suffix}.${mode === 'audio' ? 'mp3' : path.extname(output).slice(1)}`;
    res.setHeader('Content-Type', mode === 'audio' ? 'audio/mpeg' : 'video/mp4');
    res.setHeader('Content-Length', fileStat.size);
    res.download(filePath, downloadName, async () => {
      if (jobId) setTimeout(() => jobs.delete(jobId), 30_000);
      await rm(dir, { recursive: true, force: true }).catch(() => { });
    });
  } catch (err) {
    updateJob(jobId, { stage: 'Failed', percent: 0, done: true });
    if (jobId) setTimeout(() => jobs.delete(jobId), 5_000);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => { });
    if (!res.headersSent) res.status(400).json({ error: friendly(err) });
  }
});
function friendly(err) {
  const msg = String(err?.message || 'Something went wrong.');
  if (/ENOENT/.test(msg)) return 'A required tool is missing. Install yt-dlp and FFmpeg, then restart the server.';
  if (/unsupported URL|no suitable extractor/i.test(msg)) return 'This link could not be processed. Try a public link from a supported platform.';
  if (/private|login|sign in|members-only|DRM/i.test(msg)) return 'This media is restricted. SA DOWNLOADER does not bypass private access or DRM.';
  return msg.slice(0, 500);
}
const server = app.listen(PORT, '0.0.0.0', () => console.log(`SA DOWNLOADER API running on http://0.0.0.0:${PORT}`));
server.requestTimeout = 0;
attachShareSignaling(app, server);
