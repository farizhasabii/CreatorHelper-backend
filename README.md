# ShortsPublisher Backend

Node.js + TypeScript (Fastify + PostgreSQL) backend for multi-platform short video publishing: **YouTube Shorts, Instagram Reels, Facebook Reels, and TikTok**.

## Features
- **App Auth & Security:** `scrypt` password hashing, `HttpOnly` session cookies, origin CSRF guard, rate limiting, and BOLA-scoped queries.
- **OAuth 2.0 Handshakes:** YouTube (PKCE), Meta (Instagram Business/Creator + Facebook Pages picker), and TikTok (PKCE), with **AES-256-GCM** token encryption at rest and proactive token refresh.
- **Unified Video Storage:** S3-compatible presigned uploads (Cloudflare R2, Supabase Storage, AWS S3) plus `local` dev disk driver with MP4/MOV `ftyp` magic-byte checks and automatic post-publish cleanup.
- **AI Optimization & BYOK:** Per-platform Gemini title/hashtag optimization + YouTube Shorts trend lookup, supporting per-user encrypted `GEMINI_API_KEY` stored via `/api/v1/settings/ai`.
- **Publishing, Scheduling & Retries:** PostgreSQL `FOR UPDATE SKIP LOCKED` background worker with immediate publishing, shared or per-platform scheduling, reschedule, publish-now, cancel, and exponential-backoff retries.
- **Insights & Creator Tools:** Multi-platform video insights, side-by-side winner comparison, AI performance review, reusable caption/CTA presets, and saved drafts.

## Setup

1. Install dependencies and build:
   ```bash
   npm install
   npm run build
   ```
2. Copy `.env.example` to `.env` (`.env` is gitignored — **never commit `.env`**) and fill in:
   - `DATABASE_URL` — PostgreSQL 16 (local, Docker, Supabase free tier, or Neon)
   - `TOKEN_ENCRYPTION_KEY` — 64 hex chars (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
   - `STORAGE_DRIVER` — `local` (dev) or `s3` (Cloudflare R2 / Supabase S3 — required for Instagram Reels)
   - OAuth keys for each platform you want to enable (`YOUTUBE_*`, `META_*`, `TIKTOK_*`)
   - Optional server fallback `GEMINI_API_KEY` (users can also enter their own key in the UI Settings page)
3. Run PostgreSQL migrations:
   ```bash
   npm run migrate
   ```
4. Start the API + background worker:
   ```bash
   npm start
   ```

## Tests

```bash
npm test
```

## Deploy to Vercel (Free Hobby Plan — No Credit Card)
- Import this repo in Vercel (uses `api/index.ts` + `vercel.json` with 300s Fluid Compute timeout).
- Set `NODE_ENV=production`, `STORAGE_DRIVER=s3`, `WORKER_ENABLED=false`, `WORKER_CRON_SECRET`, Supabase `DATABASE_URL` + `S3_*`, `TOKEN_ENCRYPTION_KEY`, `FRONTEND_URL`, and `BACKEND_PUBLIC_URL`.
- Trigger `POST https://<your-backend>.vercel.app/api/v1/worker/run` with header `Authorization: Bearer <WORKER_CRON_SECRET>` every 1–5 minutes using free [cron-job.org](https://cron-job.org) to process queued and scheduled posts.

