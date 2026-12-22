# Cloud Backend (Cloudflare Worker + R2 + Workflows)

Serverless ingest, private audio storage, async transcription, and email delivery for **plaud-dock**.

## Endpoints & Pipeline

1. **`GET /health`**
   - Returns service health, active `sttProvider`, `emailProvider`, and `emailEnabled` flag.
2. **`POST /upload`** *(Bearer auth: `INGEST_API_TOKEN`)*
   - Streams the raw `.ogg` recording directly to private R2 (`recordings/YYYY-MM-DD/plaud_<sessionId>.ogg`).
   - Rejects empty 0-byte uploads, normalizes `X-Plaud-Recorded-At`, and deduplicates by `sessionId` (pass `?force=1` to overwrite and re-run).
   - Starts `TranscribeRecordingWorkflow` and immediately returns `200 OK` so the ESP32 can sleep. If Workflow creation fails on a fresh upload, the orphan R2 object is removed so the dock retries cleanly.
3. **`TranscribeRecordingWorkflow`**
   - **Step 1 (`transcribe-recording`):** Inspects Ogg Opus duration via low-memory R2 byte-range reads, then transcribes via `STT_PROVIDER`:
     - `gemini` *(default)* — Google `gemini-transcribe-1` (up to 8 hours per recording; streams R2 audio straight to the Gemini Files API, runs background Interactions API in `smart` mode, and immediately `DELETE`s the temporary file)
     - `workers-ai-whisper` — `@cf/openai/whisper-large-v3-turbo` (`vad_filter: true`, ~24 MB limit)
     - `workers-ai-nova3` — `@cf/deepgram/nova-3` on Workers AI (`smart_format`, `paragraphs`, `mip_opt_out: true`)
     - `parakeet` — external OpenAI-compatible `/v1/audio/transcriptions` endpoint (`PARAKEET_API_URL` + `PARAKEET_API_KEY`)
     Saves `.txt` and `.json` transcripts back into R2 (`transcripts/...`). When `GEMINI_API_KEY` is configured, also runs a `gemini-helium` (`GEMINI_SECTION_MODEL`) topic-segmentation pass that splits the transcript on semantic topic changes, adds readable paragraph breaks, generates concise section titles, and stores `sections` inside the `.json` object.
   - **Step 2 (`sign-audio-link`):** Signs a time-limited HMAC-SHA256 URL for `GET /recordings/<r2Key>?exp=...&sig=...`.
   - **Step 3 (`send-email`):** Emails the formatted HTML + plain-text digest (using generated section titles as the subject, proper `<p>` paragraphs, local `DISPLAY_TIMEZONE`, Listen + Download links, and optional in-email CSS `:checked` workspace-forward pills when `FORWARD_TARGETS` is set) via `EMAIL_PROVIDER`:
     - `smtp` *(auto-selected when `SMTP_HOST` is set)* — direct implicit-TLS (`465`) or STARTTLS (`587`) SMTP over `cloudflare:sockets` (port `25` is blocked by Cloudflare).
     - `resend` — Resend HTTP API using `Idempotency-Key` so workflow retries never send duplicate emails.
4. **`GET` / `HEAD /recordings/<r2Key>?exp=...&sig=...`** *(HMAC-signed private link)*
   - Verifies the HMAC signature and expiration, then streams the private R2 recording with HTTP `Range` support (`206 Partial Content`, suffix ranges, `416 Range Not Satisfiable`) for in-browser playback. Pass `&download=1` to force `Content-Disposition: attachment`.
5. **`GET /forward-badge.png?key=...&section=<idx|all>&target=<id>&exp=...&sig=...`** *(HMAC-signed stateless forward action)*
   - Triggered lazily on click by the in-email CSS `:checked` workspace pill buttons (no browser tab opened, no server-side state beyond the existing R2 transcript JSON). Verifies the domain-separated HMAC signature, sends a plain-text-only email containing just the chosen section (or full note) from `FORWARD_EMAIL_FROM` to the matching `FORWARD_TARGETS` address over the same SMTP credentials, and returns a dynamic `image/png` status badge (`+ SENT` / `! FAILED` / `! EXPIRED`).
6. **Ops / Debugging Endpoints** *(Bearer auth: `INGEST_API_TOKEN`)*
   - `GET /recordings?limit=50&prefix=2026-12` — list recordings stored in private R2.
   - `GET /status/<sessionId>?sign=1` — inspect Workflow status (`queued`/`running`/`complete`/`errored`), R2 metadata, saved transcript JSON, and an optional fresh signed audio link.
   - `POST /reprocess/<sessionId>` — re-enqueue transcription for an existing R2 recording without re-uploading from the dock.

## Testing Locally (No Cloudflare Account Required)

```bash
cd cloud
pnpm install
pnpm check         # Typecheck + Vitest unit/pipeline suite + Wrangler dry-run bundle
pnpm test:e2e      # Spins up real local `wrangler dev` (workerd + R2 + Workflows + TCP SMTP)
                   # with a built-in synthetic Ogg Opus fixture (or pass a real .ogg path)
```

## Production Setup & Deploy

```bash
cd cloud
pnpm exec wrangler login

# 1. Create the private R2 bucket (once)
pnpm exec wrangler r2 bucket create plaud-dock-recordings

# 2. Configure local secrets file (gitignored)
cp .dev.vars.example .dev.vars
# Edit .dev.vars with INGEST_API_TOKEN, DOWNLOAD_SIGNING_SECRET, PUBLIC_BASE_URL,
# EMAIL_FROM, EMAIL_TO, and SMTP_* (or RESEND_API_KEY)

# 3. Deploy the Worker and bulk-push all secrets/config from .dev.vars
pnpm deploy
pnpm secrets:push
```

## Live Smoke Test

```bash
# Upload a real `.ogg` recording (e.g., pulled with `plaud-probe`) and wait for transcription + email:
pnpm smoke:live /path/to/plaud_1700000001.ogg

# Or re-run transcription on an already-uploaded session:
pnpm smoke:live --reprocess 1700000001
```
