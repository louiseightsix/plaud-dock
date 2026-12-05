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

- **Firmware:** Rust (`esp-idf-svc` on ESP-IDF) — allows sharing protocol/crypto logic cleanly with host-side tooling and community Rust references like `OpenPlod`.
  - *Toolchain note:* **ESP32-C5** (RISC-V, dual-band 2.4/5 GHz) uses upstream Rust RISC-V targets, whereas **ESP32-S3** (Xtensa, 2.4 GHz only) requires the `espup` Xtensa Rust toolchain.
- **Enclosure CAD:** Python `build123d` — parametric B-Rep CAD exporting both `.step` and `.stl`.

## Open Decisions

- [ ] Plaud Note Wi-Fi Fast Transfer band: **2.4 GHz** (ESP32-S3) vs **5 GHz** (ESP32-C5)
- [ ] Transcription backend: **Workers AI (`whisper-large-v3-turbo` / Deepgram Nova-3)** vs **Parakeet** (external API)
- [ ] Email provider: **Resend** vs **Postmark** vs **Cloudflare Email**
- [ ] Email R2 link strategy: **presigned R2 URL** vs **Cloudflare Access / token-gated Worker route**
