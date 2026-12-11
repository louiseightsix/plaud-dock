# plaud-dock

A custom 3D-printed, battery-powered charging and autonomous wireless offload dock for the **Plaud Note** AI voice recorder.

Drop the bare Plaud Note onto the dock and it automatically charges the recorder, pulls new recordings over BLE + 2.4 GHz Wi-Fi Fast Transfer to microSD, uploads them to your own Cloudflare Worker, transcribes them, and emails you the transcript with a private audio playback/download link—then powers itself down to `0 µA` standby.

<p align="center">
  <img src="photos/dock-active-angle.jpg" alt="Plaud Note docked and syncing with translucent rim LED glow" width="32%" />
  <img src="photos/dock-empty.jpg" alt="Empty 3D-printed dock showing flush OEM 4-pin magnetic pogo connector" width="32%" />
  <img src="photos/dock-active-top.jpg" alt="Top-down view of docked Plaud Note showing snug asymmetric corner fit" width="32%" />
</p>

## Compatibility & Scope

- **Hardware tested:** Original **Plaud Note** (model code `888`), bare (no case), with a spare OEM 4-pin magnetic charging head wired for **5 V + GND only**.
- **Protocol support:**
  - The **ESP32 firmware** ([`firmware/`](firmware/)) currently targets **Protocol `10`** (plaintext BLE + Wi-Fi Fast Transfer, e.g., Plaud Note firmware `V0095`).
  - **Protocol `20`** (RSA-2048 pre-handshake + ChaCha20-Poly1305 encrypted BLE/Wi-Fi + `PLAUD.AI` E2EE file decryption) is implemented and tested in the shared [`tools/plaud-protocol/`](tools/plaud-protocol/) crate and desktop [`tools/plaud-probe/`](tools/plaud-probe/) CLI, but is **not yet wired into `firmware/`**. If your Plaud Note runs Protocol `20`, verify your protocol version with `plaud-probe scan` first—you will need to wire the existing `plaud-protocol` session/decryption layer into `firmware/src/ble.rs` and `firmware/src/wifi_transfer.rs`.

## How It Works

- **Pocketable drop-on form factor (`60.1 × 92.6 × 21.4 mm`):** Cord-free landing pad powered by a removable Nokia BL-5C cell (~1020 mAh) and recharged via USB-C. Translucent PLA on `top_tray` turns the internal ESP32/PMIC LEDs into a subtle rim glow while syncing.
- **Zero-standby power architecture:** One USB-C power-bank PMIC feeds both the ESP32-C3 SuperMini and the Plaud magnetic head. Dropping a non-full Plaud onto the dock auto-wakes the PMIC; when sync finishes the ESP32 enters deep sleep, and once the Plaud finishes charging (~0.20 A → 0.00 A) the PMIC cuts 5 V back to `0 µA`. A tactile side `KEY` button forces a wake when re-docking at 100% battery or uploading recordings buffered during travel.
- **Autonomous ESP32-C3 sync (`firmware/`):**
  1. Wakes on dock drop-in (or side `KEY` press).
  2. Connects over BLE, checks `/sdcard/plaud/ledger.json`, and skips Wi-Fi if all sessions are already synced.
  3. Triggers Plaud's 2.4 GHz Wi-Fi Fast Transfer, streams bare 80-byte Opus frames, and muxes playable `.ogg` files onto microSD (non-destructive—never deletes recordings from the Plaud).
  4. Joins home Wi-Fi, streams pending `.ogg` files to the Cloudflare Worker, marks them uploaded in `ledger.json`, and enters deep sleep.
- **Private Cloudflare pipeline (`cloud/`):**
  1. Authenticated `POST /upload` streams raw audio to a private **R2** bucket and enqueues a **Cloudflare Workflow** (returning `200 OK` immediately so the dock can sleep).
  2. Transcribes asynchronously via **Workers AI Whisper** (`@cf/openai/whisper-large-v3-turbo`), **Deepgram Nova-3**, or an external OpenAI-compatible **Parakeet** endpoint.
  3. Emails the transcript via **SMTP** (`cloudflare:sockets` TLS/STARTTLS) or **Resend**, along with an HMAC-SHA256 signed private playback/download link supporting HTTP `Range` requests.

## Build Your Own

1. **Check your Plaud Note protocol & grab your `bindToken`:**
   Use [`tools/plaud-probe/`](tools/plaud-probe/README.md) (`cargo run -p plaud-probe -- scan`) to confirm your device's serial and `protocol_version`, and follow the instructions there to retrieve your Plaud `user_id` (`bindToken`).
2. **Source components:**
   See [`docs/bom.md`](docs/bom.md) for the full parts list, exact dimensions, and mechanical hardware. If any off-the-shelf board you source differs slightly in size, adjust [`hardware/enclosure/src/params.py`](hardware/enclosure/src/params.py) and re-run `build.py`.
3. **3D-print the enclosure:**
   Pre-exported `.step` and `.stl` files live in [`hardware/enclosure/exports/`](hardware/enclosure/exports/). See [`hardware/enclosure/README.md`](hardware/enclosure/README.md) for slicing settings and regenerating custom CAD exports with `build123d`.
4. **Wire, bench-test, and assemble:**
   Follow [`hardware/electronics/README.md`](hardware/electronics/README.md) for the wiring diagram, SPI microSD voltage warning, pinouts, and mechanical assembly sequence. Bench-test BLE/Wi-Fi/SD/upload before gluing the magnetic head and tactile switch into the shell.
5. **Deploy the Cloudflare backend:**
   Follow [`cloud/README.md`](cloud/README.md) to create the private R2 bucket, configure `.dev.vars`, deploy the Worker + Workflow, and run a smoke test.
6. **Configure & flash the ESP32-C3 SuperMini:**
   Follow [`firmware/README.md`](firmware/README.md) to install the Rust ESP-IDF toolchain, populate `firmware/.env` (with `DEEP_SLEEP_AFTER_SYNC=1` for the assembled dock), build, and flash.

## Repository Structure

```text
plaud-dock/
├── docs/
│   ├── architecture.md       # End-to-end system design & ESP32 state machine
│   ├── bom.md                # Bill of materials, dimensions & electrical specs
│   └── protocol.md           # Plaud Note BLE & Wi-Fi Fast Transfer specification
├── tools/
│   ├── plaud-protocol/       # Shared platform-agnostic Rust protocol & Ogg Opus crate
│   └── plaud-probe/          # Host-side Rust CLI for BLE/Wi-Fi testing & provisioning
├── cloud/                    # Cloudflare Worker + R2 + Workflow + STT + Email
├── firmware/                 # ESP32-C3 SuperMini Rust firmware (esp-idf-svc)
├── hardware/
│   ├── electronics/          # Wiring diagram, pinouts & mechanical assembly order
│   └── enclosure/            # Parametric build123d CAD + exported STEP/STL models
└── photos/                   # Finished build photos
```
