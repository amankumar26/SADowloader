# SA DOWNLOADER

A minimal React + Express media downloader starter. It detects common source platforms, fetches media metadata, and lets a user download video or extract audio, optionally trimming by start/end time.

## Requirements
- Node.js 20+
- Python 3.10+ and `yt-dlp` (`python -m pip install -U yt-dlp`)
- FFmpeg installed and available on PATH

## Run locally
```bash
npm run install:all
npm run dev
```
Frontend: http://localhost:5173  
API: http://localhost:4000

## Supported source detection
YouTube, Instagram, TikTok, Facebook, X/Twitter, Vimeo, Reddit and direct media URLs. Actual extraction depends on each platform's current public access and yt-dlp support. Some sites may require login or may block extraction.

## Important limitations
- Use only media you own, have permission to download, or are otherwise legally allowed to save.
- This starter does not bypass DRM, paywalls, private posts, account restrictions or access controls. It does not accept cookies or credentials.
- Platform terms and copyright laws apply. A detected source is not a guarantee that downloading is permitted or technically available.
- Deploying requires a server with FFmpeg and yt-dlp installed. Many serverless hosts do not support long-running media processing.
- For production, add authentication, rate limits, queueing, storage cleanup, per-user quotas, monitoring and stricter network egress controls.
