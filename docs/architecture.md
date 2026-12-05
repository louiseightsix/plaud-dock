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

## Locked-In Stack Choices

- **Firmware:** Rust (`esp-idf-svc` on ESP-IDF) — allows sharing protocol/crypto logic cleanly with host-side tooling and community Rust references like `OpenPlod`.
- **Enclosure CAD:** Python `build123d` — parametric B-Rep CAD exporting both `.step` and `.stl`.

## Open Decisions

- [ ] Plaud Note Wi-Fi Fast Transfer band: **2.4 GHz** (ESP32-S3) vs **5 GHz** (ESP32-C5)
- [ ] Transcription backend: **Workers AI (`whisper-large-v3-turbo` / Deepgram Nova-3)** vs **Parakeet** (external API)
- [ ] Email provider: **Resend** vs **Postmark** vs **Cloudflare Email**
