# System Architecture

## Product Vision, Use Cases & Interaction Model

- **Form factor:** A **pocket-sized, portable, battery-powered drop-on landing pad** (~85.6 × 54.1 mm footprint, ~15–20 mm thick) built for the **bare Plaud Note** (no case).
- **Where it lives:** Cord-free on a desk, nightstand, or kitchen table, and compact enough to toss in a bag or pocket for travel. Recharged periodically via USB-C.
- **Interaction model:**
  1. Day-to-day carry is the **bare Plaud Note**. Taking the Plaud off the dock before recording (going for a run, wandering around the house, traveling) is an expected assumption.
  2. When finished, you simply **drop the Plaud onto the dock**—no buttons to press.
  3. Docking automatically triggers charging and wireless offload (BLE → 2.4 GHz Wi-Fi Fast Transfer → microSD → home Wi-Fi → Cloudflare Worker → transcript + private audio link emailed to you).
  4. **Travel / offline resilience:** When away from home Wi-Fi, pulled recordings are buffered locally on microSD and uploaded once known Wi-Fi is available again.
  5. **Power-only magnetic head:** The OEM 4-pin magnetic head carries **5V + GND only**; all recording transfer is wireless.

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

## Dock Detection & Power Trigger Architectures (Pending Bench Test)

Two candidate hardware approaches can detect when the Plaud Note is dropped onto the dock and manage its 5V charging rail. Choosing between them depends on bench measurements of the Plaud Note's actual charging current and BLE wake behavior (see below).

### Option A — Charge-Current Auto-Wake (Power-Bank PMIC)

Uses a power-bank PMIC with built-in **load-insertion detection** and **low-current auto-shutoff** (e.g., an auto-wake IP5306 / IP5328 / SW6106 class module), with both the Plaud magnetic head and the ESP32 fed from its 5V output:

1. **Idle:** 5V boost is completely **OFF**; ESP32 is unpowered (**0 µA**).
2. **Plaud drops on:** Plaud's charging circuit draws an initial load pulse → PMIC auto-wakes 5V → **ESP32 cold-boots** and immediately runs BLE → Wi-Fi Fast Transfer → Cloudflare upload, then enters deep sleep (~10 µA).
3. **Auto-shutoff:** While charging (~300–500 mA), the Plaud keeps the PMIC awake. Once the Plaud reaches 100% *and* the ESP32 is asleep, total current drops below the PMIC's cutoff (~50 mA) and the PMIC cuts 5V back to **0 µA**.

| Pros | Cons / Risks |
| --- | --- |
| Minimal part count & wiring (no Hall sensor, no separate 3.3V LDO or MOSFET load switch) | **~99% battery edge case:** If you take the Plaud off at 100%, record a quick 2–5 min note around the house, and re-dock it, the Plaud may draw too little current (~5–15 mA) to cross the PMIC's auto-wake threshold |
| Literally **0 µA** idle battery draw when nothing is docked | **USB-C plugged-in behavior:** Most power-bank ICs hold 5V continuously ON while recharging via USB-C, so dropping the Plaud on while plugged in won't produce a fresh boot trigger (and some drop 5V briefly on USB plug/unplug) |
| Automatic full-charge 5V shutoff without firmware timers | **No background upload retries while undocked:** Recordings pulled during travel wait until the next dock at home, USB-C plug-in, or manual button press |
| No mechanical/magnetic sensor alignment needed | **Module lottery:** Many cheap power-bank boards disable auto-wake (button-only) and require bench verification |

### Option B — Presence Trigger (Hall Sensor / Microswitch) + Always-On 3.3V Rail + Switched 5V Boost

Separates MCU logic power from Plaud charging power: an ultra-low-quiescent **3.3V LDO** keeps the ESP32 in deep sleep (~15–25 µA), while a **GPIO-enabled 5V boost** feeds the Plaud magnetic head only when needed:

1. **Idle:** 5V boost is **OFF**; ESP32 is in deep sleep (~20 µA → weeks/months on a 1200–1500 mAh LiPo).
2. **Plaud drops on:** A hidden **Hall-effect sensor** (e.g., DRV5032) or a tiny **low-force tray microswitch** fires a hardware GPIO wake → ESP32 wakes immediately regardless of Plaud battery level.
3. **Charge + Sync:** ESP32 enables the 5V boost, runs BLE → Wi-Fi Fast Transfer → microSD → Cloudflare upload, and reads the Plaud's battery % over BLE/Wi-Fi.
4. **Smart 5V shutoff:**
   - If the Plaud is already ≥95–98%, ESP32 turns 5V **OFF immediately** after syncing to save dock battery.
   - If the Plaud needs charging, ESP32 uses **deep-sleep GPIO hold** to keep the 5V boost ON while asleep, waking on a timer (~20–30 min) or immediately on lift-off to shut 5V OFF once full/removed.

| Pros | Cons / Risks |
| --- | --- |
| **100% reliable trigger at any Plaud battery level** (including quick 5-min notes at 99%) | Slightly more components & wiring (charger + 3.3V LDO + 5V boost w/ EN + presence sensor) |
| Works identically whether running on LiPo or plugged into USB-C | Small standby draw (~15–25 µA deep sleep, though still lasts weeks/months) |
| **Smart battery management:** can skip charging if Plaud is already near full, and cuts 5V instantly on lift-off | Requires physical placement of the Hall sensor (aligned to Plaud magnets) or tray switch |
| **Travel auto-retry:** can wake briefly every ~30 min *only when pending microSD uploads exist* to upload automatically upon returning home | Slightly more firmware state management (edge-triggered dock/undock + charge-monitoring timer) |

### Bench-Test Decision Criteria (USB Power Meter)

Before locking in Option A vs. Option B, measure the real Plaud Note on 5V:
1. **Normal charging (<80%):** steady mA draw (purple LED).
2. **Full & idle (100%, green LED):** steady mA draw (checks whether auto-shutoff will trip cleanly).
3. **Quick-note re-dock (~99%):** take off at 100%, record 2–5 min, re-dock — measure initial current spike (peak & duration) and steady draw.
4. **Idle BLE wake:** after sitting untouched, confirm whether applying 5V automatically wakes BLE advertising (`0x504C`) without pressing a button.

## ESP32 Sync State Machine (Target)

1. **Idle / Sleep:** 5V Plaud charging disabled; ESP32 either unpowered (Option A) or in deep sleep on the 3.3V rail (Option B).
2. **Wake:** Triggered when the Plaud Note is dropped onto the dock (charge-current auto-wake in Option A; presence sensor GPIO wake in Option B, plus optional periodic retry timer for pending microSD uploads).
3. **Charge Enable:** 5V rail powers the OEM magnetic charging head (automatic in Option A; GPIO-enabled in Option B).
4. **BLE Session:** Scan/connect to Plaud Note (`0x504C`), handshake, optionally read battery %, and send `OpenWifiReq` (cmd `10`).
5. **Pull Audio:** Tear down BLE → join Plaud's 2.4 GHz temporary AP → run local WebSocket server (`:8081`) → stream any recordings not yet in the microSD `session_id` ledger (non-destructive; never deletes from Plaud).
6. **Upload:** Disconnect from Plaud AP → join home/known Wi-Fi → stream pending `.ogg` files from microSD to Cloudflare Worker → mark synced on `200 OK`.
7. **Sleep / Shutoff:** Return MCU to deep sleep; shut off 5V once charging finishes or the Plaud is lifted off (PMIC low-current cutoff in Option A; BLE battery check / timer / lift-off wake in Option B).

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

- [ ] **Dock trigger & power architecture:** **Option A (charge-current auto-wake PMIC)** vs. **Option B (presence trigger + 3.3V LDO + switched 5V boost)** — pending USB power-meter bench test on the real Plaud Note.
- [ ] **Final MCU board:** **ESP32-C3 SuperMini** (already hardware-verified on Stage 1 at 260 KB/s with 193 KB free heap) vs. **Seeed XIAO ESP32S3** (more RAM/PSRAM/GPIO, built-in LiPo charger).
- [ ] **Final production STT choice:** **Workers AI (`whisper-large-v3-turbo` / Deepgram Nova-3)** vs. external **Parakeet** endpoint (all three wired in `cloud/` via `STT_PROVIDER`).
- [ ] **Remaining mechanical choices** in `docs/bom.md` (OEM cable shortening vs. uncut routing, self-tapping M2 vs. heat-set inserts, caliper measurements of final parts).
