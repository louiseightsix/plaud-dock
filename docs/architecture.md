# System Architecture

## Overview & Interaction Model

- **Form factor:** A pocket-sized, battery-powered drop-on landing pad (`60.1 × 92.6 × 21.4 mm`) built for the **bare Plaud Note** (no case). Recharged periodically via USB-C.
- **Day-to-day flow:**
  1. Carry and record with the bare Plaud Note as usual.
  2. Drop the Plaud Note onto the dock when finished—no buttons required if the Plaud is below 100% battery.
  3. Docking triggers charging and wireless offload (BLE → 2.4 GHz Wi-Fi Fast Transfer → microSD → home Wi-Fi → Cloudflare Worker → transcript + private audio link emailed to you).
  4. **Manual wake override:** Pressing the side `KEY` button wakes the dock immediately—useful when re-docking a Plaud that is already at 100% (`0.00 A` draw) or when uploading recordings buffered during travel.
  5. **Travel / offline buffering:** When away from home Wi-Fi, pulled recordings remain safely buffered on microSD and upload automatically on the next wake within range of home Wi-Fi.
  6. **Power-only magnetic head:** The OEM 4-pin magnetic head carries **5 V + GND only**; newer Plaud firmware disables USB mass storage over the magnetic port, so all audio retrieval is wireless.

## End-to-End Pipeline

```mermaid
flowchart LR
    Plaud["Plaud Note"] -- "BLE handshake + 2.4 GHz Wi-Fi Fast Transfer" --> ESP32["ESP32-C3 SuperMini"]
    ESP32 -- "Ogg Opus + ledger.json" --> SD["microSD (SPI)"]
    ESP32 -- "HTTPS POST /upload (Home Wi-Fi)" --> Worker["Cloudflare Worker"]
    Worker -- "Stream raw .ogg" --> R2["Private Cloudflare R2"]
    Worker -- "Enqueue async job" --> WF["Cloudflare Workflow"]
    WF -- "Fetch audio" --> R2
    WF -- "Transcribe" --> STT["Gemini Transcribe 1 / Whisper / Nova-3 / Parakeet"]
    WF -- "Transcript + HMAC-signed R2 link" --> Email["SMTP / Resend"]
```

## Power & Dock-Trigger Design

A single all-in-one **USB-C power-bank PMIC** (charging + Li-ion protection + 5 V 2 A boost + load-insertion auto-wake + low-current auto-shutoff + `KEY` pad) feeds both the **ESP32-C3 SuperMini** (`5V` pin) and the **Plaud magnetic head** (`5V + GND`):

1. **Idle (`0 µA`):** 5 V boost is off and the ESP32 is completely unpowered.
2. **Wake:** Dropping a non-full Plaud onto the magnetic head draws ~`0.20 A`, crossing the PMIC's auto-wake threshold and cold-booting the ESP32. Pressing the external tactile `KEY` button bridges `KEY` to `GND` for the same cold boot at any Plaud battery level.
3. **Sync & Deep Sleep:** The ESP32 completes one sync cycle and enters deep sleep (`DEEP_SLEEP_AFTER_SYNC=1`), dropping its draw to ~2 mA (board quiescent).
4. **Auto-Shutoff:** While the Plaud charges (~`0.20 A`), it keeps the PMIC awake. Once full, Plaud charging current tapers cleanly (`0.08 A → 0.05 A → 0.03 A → 0.00 A`), dropping total load below the PMIC cutoff (~45–50 mA) and cutting 5 V back to `0 µA`.

### Why This Architecture Over a Hall Sensor + Separate Boost/LDO?

Bench testing showed the Plaud Note draws a steady `0.20 A` while charging, tapers cleanly to `0.00 A` when full (tripping standard power-bank auto-shutoff), and only fails to auto-wake when re-docked at true 100% (`0.00–0.02 A`). Pairing one off-the-shelf power-bank PMIC with a single tactile `KEY` button eliminates a separate charger, LDO, MOSFET load switch, and Hall sensor—giving true `0 µA` standby, built-in Li-ion protection, minimal wiring, and effortless fit inside a pocketable shell.

## ESP32 Sync State Machine

1. **Boot & Mount SD:** Initialize SPI microSD (`/sdcard/plaud/`) and load `ledger.json` (tracks `pulled` and `uploaded` `session_id`s).
2. **BLE Discovery & Smart-Skip:**
   - Scan for Plaud Note (`0x504C` / `0x1910`), connect, handshake, and fetch the session list (`GetRecSessions`, cmd `26`).
   - If all sessions are already recorded in `ledger.json`, skip Wi-Fi Fast Transfer to save battery.
   - Otherwise send `OpenWifiReq` (cmd `10`) to start the Plaud's 2.4 GHz hotspot.
   - Fully deinitialize NimBLE (`BLEDevice::deinit_full()`) to reclaim RAM and hand the 2.4 GHz radio to Wi-Fi.
3. **Plaud Wi-Fi Fast Transfer:**
   - Join the Plaud's 2.4 GHz AP and start a local TCP/WebSocket server on port `8081` (the Plaud connects outbound to the dock).
   - Stream each missing session's bare 80-byte CELT Opus frames, muxing them on the fly into `/sdcard/plaud/plaud_<session_id>.ogg`, and persist `ledger.json`. Never deletes recordings from the Plaud.
4. **Home Wi-Fi Cloud Upload:**
   - If any sessions in `ledger.json` are not yet uploaded (including travel-buffered recordings when no Plaud is nearby), join home Wi-Fi.
   - Stream each pending `.ogg` in 4 KB chunks via HTTPS (`esp_crt_bundle_attach`) `POST /upload` with Bearer auth.
   - Mark `uploaded = true` in `ledger.json` on `200 OK`.
5. **Deep Sleep:** Enter deep sleep (`DEEP_SLEEP_AFTER_SYNC=1`) so the PMIC auto-shuts off once the Plaud finishes charging. (With `DEEP_SLEEP_AFTER_SYNC=0`, the firmware stays awake for bench development and triggers another cycle on `BOOT` button press.)

## Shared Rust Protocol Crate

Protocol framing, BLE advertisements, Wi-Fi Fast Transfer PDUs, Ogg Opus muxing, and Protocol-20 cryptography live in [`tools/plaud-protocol/`](../tools/plaud-protocol/) as a platform-agnostic Rust crate. Both the host-side CLI ([`tools/plaud-probe/`](../tools/plaud-probe/)) and the ESP32 firmware ([`firmware/`](../firmware/)) depend on this crate directly.

## Cloudflare Backend Design

- **Fast async handoff:** `POST /upload` streams incoming audio directly to private **R2**, deduplicates by `sessionId`, starts a **Cloudflare Workflow** (`TranscribeRecordingWorkflow`), and immediately returns `200 OK` so the ESP32 doesn't burn battery waiting for transcription.
- **Auth & privacy:**
  - Dock uploads authenticate with a static Bearer token (`INGEST_API_TOKEN`) stored as a Worker secret.
  - The R2 bucket stays **100% private** with no public access or S3 credentials required. Emails embed a time-limited HMAC-SHA256 signed Worker URL (`GET /recordings/<key>?exp=...&sig=...`) that verifies the signature and streams from R2 with full HTTP `Range` support for in-browser playback (`&download=1` forces attachment download).
- **Pluggable STT (`STT_PROVIDER`):**
  - `gemini` *(default)* — Google `gemini-transcribe-1` (streams R2 audio directly to Gemini Files API + async Interactions API in `smart` mode for recordings up to 8 hours, then deletes the temporary file immediately).
  - `workers-ai-whisper` — `@cf/openai/whisper-large-v3-turbo` on Cloudflare Workers AI (~24 MB per-request limit; Plaud Ogg Opus is ~7–14 MB/hr).
  - `workers-ai-nova3` — `@cf/deepgram/nova-3` on Workers AI.
  - `parakeet` — external OpenAI-compatible `/v1/audio/transcriptions` endpoint (e.g., self-hosted or hosted NVIDIA Parakeet).
- **Pluggable Email (`EMAIL_PROVIDER`):**
  - `smtp` — direct implicit-TLS (port `465`) or STARTTLS (port `587`) SMTP over `cloudflare:sockets`.
  - `resend` — Resend HTTP API with `Idempotency-Key` deduplication across workflow retries.
