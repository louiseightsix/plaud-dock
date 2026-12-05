# plaud-dock

A custom 3D-printed portable charging and autonomous offload dock for the **Plaud Note** AI voice recorder.

## Goals

- **Form factor & use case:** Pocket-sized, cord-free, battery-powered **drop-on landing pad** for the **bare Plaud Note** (~85.6 × 54.1 mm footprint, ~15–20 mm thick)—sits untethered on a desk, nightstand, or kitchen table and packs easily for travel.
- **Interaction model:** Take the bare Plaud off the dock to record, then drop it back onto the dock when done—charging and wireless offload start automatically with no buttons.
- **Power:** Internal LiPo battery (1000–1500 mAh), USB-C recharging input, and flush-mounted OEM 4-pin magnetic charging head (**5V + GND only**).
- **Autonomous sync (ESP32):**
  1. Detect when the Plaud Note is dropped onto the dock (evaluating **charge-current auto-wake PMIC** vs. **Hall-effect / presence trigger + switched 5V boost** via bench test; see `docs/architecture.md`).
  2. Connect to the Plaud Note over BLE and trigger 2.4 GHz Wi-Fi Fast Transfer.
  3. Pull new recordings onto a local microSD card (non-destructive; also buffers recordings during travel).
  4. Connect to home Wi-Fi and upload recordings to a Cloudflare Worker.
- **Cloud pipeline (Cloudflare):**
  1. Store raw audio in private **Cloudflare R2**.
  2. Transcribe asynchronously via **Whisper / Deepgram Nova-3** (Workers AI) or **Parakeet** (external inference).
  3. Email the transcript (via Resend) along with a signed private link to the recording on R2.

## Repository Structure

```text
plaud-dock/
├── docs/                     # Architecture, Plaud protocol notes, BOM & wiring
├── tools/
│   ├── plaud-protocol/       # Shared platform-agnostic Rust protocol crate
│   └── plaud-probe/          # Host-side Rust CLI for BLE / Wi-Fi Fast Transfer
├── cloud/                    # Cloudflare Worker + R2 + Workflow + STT + Email
├── firmware/                 # ESP32 Rust firmware (esp-idf-svc)
└── hardware/
    ├── enclosure/            # 3D-printable build123d CAD + exported STEP/STL models
    └── electronics/          # Wiring diagrams & schematics
```

## Build Phases

1. **Phase 1 — Protocol Spike (`tools/plaud-probe/`):** Verify Plaud Note BLE handshake, Wi-Fi Fast Transfer band (2.4 vs 5 GHz), and recording extraction from a laptop.
2. **Phase 2 — Cloud Pipeline (`cloud/`):** Build & deploy Worker → R2 → async STT → email notification.
3. **Phase 3 — Electronics & Firmware (`firmware/`, `hardware/electronics/`):** Finalize BOM, breadboard, and implement ESP32 sync state machine.
4. **Phase 4 — Enclosure (`hardware/enclosure/`):** Measure finalized parts + OEM magnetic head and design/print the credit-card-footprint enclosure.
