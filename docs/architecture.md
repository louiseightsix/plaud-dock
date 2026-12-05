# System Architecture

## End-to-End Flow

```mermaid
flowchart LR
    Plaud["Plaud Note"] -- "BLE handshake + Wi-Fi Fast Transfer" --> ESP32["ESP32 (in Dock)"]
    ESP32 -- "Local buffer" --> SD["microSD Card"]
    ESP32 -- "HTTPS POST (Home Wi-Fi)" --> Worker["Cloudflare Worker"]
    Worker -- "Stream audio" --> R2["Cloudflare R2"]
    Worker -- "Trigger async job" --> WF["Cloudflare Workflow / Queue"]
    WF -- "Fetch audio" --> R2
    WF -- "Transcribe" --> STT["Whisper (Workers AI) / Parakeet"]
    WF -- "Send transcript + private R2 link" --> Email["Email Provider"]
```

## ESP32 Sync State Machine (Target)

1. **Deep Sleep:** 3.3V domain asleep; 5V Plaud charging boost disabled (or smart-managed).
2. **Wake:** Hall-effect sensor detects Plaud Note placed on the magnetic dock (or periodic timer retries pending SD uploads).
3. **Charge Enable:** Enable 5V rail to the OEM magnetic charging head.
4. **BLE Session:** Scan/connect to Plaud Note, perform encrypted handshake, list recordings, diff against already-synced recording IDs stored on SD.
5. **Pull Audio:** Trigger Wi-Fi Fast Transfer over BLE → connect to Plaud's temporary AP → download new `.ogg` files to microSD (with BLE fallback if needed).
6. **Upload:** Disconnect from Plaud AP → connect to home Wi-Fi → stream pending files from microSD to Cloudflare Worker → mark synced on `200 OK`.
7. **Sleep:** Keep charging if needed (or monitor charge current/timer) and return MCU to deep sleep.

## Shared Rust Protocol Crate Strategy

Because the firmware uses **Rust (`esp-idf-svc`)**, we can implement the Plaud protocol framing and cryptography as a platform-agnostic Rust crate (e.g., `plaud-protocol`):
- Validate it first on a laptop against the real Plaud Note (e.g., via `btleplug` in `tools/plaud-probe/`).
- Import that exact same tested crate directly into `firmware/` without rewriting the protocol logic.

## Cloudflare Backend Design & Constraints

- **Fast async handoff:** The upload Worker streams the incoming audio straight to **R2**, enqueues a **Cloudflare Workflow** (or Queue message), and immediately returns `200 OK` so the ESP32 doesn't stay awake burning battery waiting for transcription.
- **Auth & privacy:**
  - ESP32 → Worker uploads authenticated via a static bearer token stored as a Worker secret.
  - The R2 bucket remains **private**. The email links to the audio via either a time-limited **presigned R2 URL** or an authenticated **Worker route** (e.g., Cloudflare Access or signed token), never a public bucket.
- **Transcription model constraints:**
  - **Cloudflare Workers AI** natively hosts `@cf/openai/whisper-large-v3-turbo` and **Deepgram Nova-3**.
  - **NVIDIA Parakeet** is *not* natively hosted on Workers AI; using Parakeet requires calling an external inference endpoint (e.g., Modal, DeepInfra, or a self-hosted server).
  - **Payload limits:** Workers AI Whisper has a practical ~25 MB per-request ceiling. Plaud's Ogg Opus recordings are compact (~7–14 MB/hr), so most recordings fit directly, but multi-hour recordings will require chunking (or Deepgram Nova-3).

## Locked-In Stack Choices

- **MCU:** **ESP32-S3** (e.g., Seeed XIAO ESP32S3) — Phase 1 verified the Plaud Note's Wi-Fi Fast Transfer hotspot runs on **2.4 GHz** (and protocol `10` plaintext BLE), so ESP32-S3's 2.4 GHz Wi-Fi + BLE 5 + ample RAM/PSRAM is a clean fit.
- **Firmware:** Rust (`esp-idf-svc` on ESP-IDF) — imports the shared `tools/plaud-protocol/` crate directly.
- **Enclosure CAD:** Python `build123d` — parametric B-Rep CAD exporting both `.step` and `.stl`.
- **Private R2 Audio Link:** HMAC-SHA256 signed Worker download URL (`GET /recordings/:key?exp=...&sig=...`) with HTTP `Range` support — keeps the R2 bucket 100% private with zero S3 API keys required.
- **Cloud STT & Email:** Pluggable STT in `cloud/` defaulting to **Workers AI (`@cf/openai/whisper-large-v3-turbo`)** with built-in adapters for **Deepgram Nova-3** (Workers AI) and external **Parakeet**; email via **Resend** HTTP API.

## Open Decisions

- [ ] Final production STT choice: **Workers AI (`whisper-large-v3-turbo` / Deepgram Nova-3)** vs external **Parakeet** endpoint (all three wired in `cloud/` via `STT_PROVIDER`)
- [ ] Mechanical enclosure choices in `docs/bom.md` (bare vs cased fit, alignment rim, LED viewing slot)
