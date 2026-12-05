# cloud

Cloudflare Worker + R2 + Workflows backend for **plaud-dock**.

## Architecture

1. **`POST /upload`** (Bearer-authenticated with `INGEST_API_TOKEN`)
   - Streams the raw `.ogg` recording directly to private R2 (`recordings/YYYY-MM-DD/plaud_<sessionId>.ogg`).
   - Deduplicates by `sessionId` (pass `?force=1` to reprocess).
   - Starts a **Cloudflare Workflow** (`TranscribeRecordingWorkflow`) and immediately returns `200 OK` so the ESP32 can sleep right away.
2. **`TranscribeRecordingWorkflow`**
   - Fetches audio from R2 and transcribes via `STT_PROVIDER`:
     - `workers-ai-whisper` *(default)* — `@cf/openai/whisper-large-v3-turbo`
     - `workers-ai-nova3` — `@cf/deepgram/nova-3` on Workers AI
     - `parakeet` — external OpenAI-compatible endpoint (`PARAKEET_API_URL` + `PARAKEET_API_KEY`)
   - Saves the `.txt` and `.json` transcript back into R2 (`transcripts/...`).
   - Signs a time-limited HMAC-SHA256 URL for `GET /recordings/<r2Key>?exp=...&sig=...`.
   - Emails the transcript and private audio link via **Resend**.
3. **`GET /recordings/<r2Key>?exp=...&sig=...`**
   - Verifies the HMAC signature and expiration, then streams the private R2 recording with HTTP `Range` support for in-browser playback.

## Setup & Deploy

```bash
cd cloud
pnpm install
pnpm test
pnpm typecheck

# 1. Create the private R2 bucket (once)
pnpm exec wrangler r2 bucket create plaud-dock-recordings

# 2. Configure `PUBLIC_BASE_URL`, `EMAIL_FROM`, `EMAIL_TO`, and `STT_PROVIDER` in wrangler.jsonc

# 3. Set production secrets
pnpm exec wrangler secret put INGEST_API_TOKEN
pnpm exec wrangler secret put DOWNLOAD_SIGNING_SECRET
pnpm exec wrangler secret put RESEND_API_KEY
# Optional if STT_PROVIDER="parakeet":
# pnpm exec wrangler secret put PARAKEET_API_URL
# pnpm exec wrangler secret put PARAKEET_API_KEY

# 4. Deploy
pnpm deploy
```

## Quick End-to-End Test with a Real `.ogg`

```bash
curl -X POST "https://plaud-dock-worker.<your-subdomain>.workers.dev/upload" \
  -H "Authorization: Bearer <INGEST_API_TOKEN>" \
  -H "Content-Type: audio/ogg" \
  -H "X-Plaud-Session-Id: 1764880000" \
  --data-binary @../tools/plaud-out/plaud_1764880000.ogg
```
