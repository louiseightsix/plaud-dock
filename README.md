# plaud-dock

A custom 3D-printed portable charging and autonomous offload dock for the **Plaud Note** AI voice recorder.

## Goals

- **Form factor:** Same footprint as the Plaud Note (~85.6 × 54.1 mm), thicker to house electronics and battery.
- **Power:** Internal LiPo battery, USB-C charging input, and integrated Plaud 4-pin magnetic charging head.
- **Autonomous sync (ESP32):**
  1. Detect when the Plaud Note is docked (Hall-effect sensor wakes ESP32 from deep sleep).
  2. Connect to the Plaud Note over BLE and trigger Wi-Fi Fast Transfer (or BLE download fallback).
  3. Pull new recordings onto a local microSD card.
  4. Connect to home Wi-Fi and upload recordings to a Cloudflare Worker.
- **Cloud pipeline (Cloudflare):**
  1. Store raw audio in **Cloudflare R2**.
  2. Transcribe asynchronously via **Whisper** (Workers AI) or **Parakeet** (external inference).
  3. Email the transcript along with a private link to the recording on R2.

## Repository Structure

```text
plaud-dock/
├── docs/                     # Architecture, Plaud protocol notes, BOM & wiring
├── tools/
│   └── plaud-probe/          # Host-side Python spike for BLE / Wi-Fi Fast Transfer
├── cloud/                    # Cloudflare Worker + R2 + Workflow + STT + Email
├── firmware/                 # ESP32 firmware
└── hardware/
    ├── enclosure/            # 3D-printable CAD + exported STEP/STL models
    └── electronics/          # Wiring diagrams & schematics
```

## Build Phases

1. **Phase 1 — Protocol Spike (`tools/plaud-probe/`):** Verify Plaud Note BLE handshake, Wi-Fi Fast Transfer band (2.4 vs 5 GHz), and recording extraction from a laptop.
2. **Phase 2 — Cloud Pipeline (`cloud/`):** Build & deploy Worker → R2 → async STT → email notification.
3. **Phase 3 — Electronics & Firmware (`firmware/`, `hardware/electronics/`):** Finalize BOM, breadboard, and implement ESP32 sync state machine.
4. **Phase 4 — Enclosure (`hardware/enclosure/`):** Measure finalized parts + OEM magnetic head and design/print the credit-card-footprint enclosure.
