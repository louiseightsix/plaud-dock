# AGENTS.md

Guidance for AI coding agents working on **plaud-dock**.

## Project Overview

**plaud-dock** is a custom 3D-printed portable charging and autonomous offload dock for the **Plaud Note** AI voice recorder:
- **Enclosure:** Credit-card footprint (~85.6 × 54.1 mm), deeper to house an internal LiPo battery, USB-C charging, ESP32, microSD, and a flush-mounted OEM 4-pin magnetic charging head.
- **Firmware (ESP32):** Wakes via Hall-effect sensor when the Plaud Note docks → enables 5V charging → triggers Plaud Wi-Fi Fast Transfer over BLE (or BLE fallback) → pulls `.ogg` recordings to microSD → joins home Wi-Fi → uploads to a Cloudflare Worker → returns to deep sleep.
- **Cloud (Cloudflare):** Worker streams uploads to private **R2** → triggers async **Workflow/Queue** → transcribes via **Whisper** (Workers AI) or **Parakeet** (external API) → emails the transcript and a private link to the R2 recording.

## Repository Layout & Stacks

| Path | Purpose | Stack |
| --- | --- | --- |
| `docs/` | Architecture, protocol notes, BOM & wiring | Markdown |
| `tools/plaud-probe/` | Host-side BLE & Wi-Fi Fast Transfer test client | Rust (`btleplug`, shared protocol crate) |
| `cloud/` | Ingest Worker, R2, async transcription, email | TypeScript / Cloudflare Wrangler |
| `firmware/` | ESP32 dock firmware | Rust (`esp-idf-svc` on ESP-IDF) |
| `hardware/enclosure/` | Parametric 3D-printable enclosure (`.step` + `.stl`) | Python (`build123d`) |
| `hardware/electronics/` | Wiring diagrams, pinouts, schematics | Markdown / KiCad (if needed) |
| `.agents/plan.md` | Living roadmap & progress tracker | Markdown |

## Key Documentation

Read before making major design or implementation changes:
- `.agents/plan.md` — current phase, completed steps, next actions, and blockers.
- `docs/architecture.md` — end-to-end flow, ESP32 state machine, Cloudflare constraints, locked-in choices.
- `docs/protocol.md` — Plaud Note BLE & Wi-Fi Fast Transfer protocol details and verification checklist.
- `docs/bom.md` — Plaud dimensions, candidate components, power architecture rationale, open mechanical choices.

## Working Conventions

- **Keep toolchains isolated:** Never mix Rust, Node/Wrangler, and Python dependencies at the repo root; keep manifests inside `tools/`, `firmware/`, `cloud/`, and `hardware/enclosure/`.
- **Share Plaud protocol logic in Rust:** Keep protocol framing and cryptography platform-agnostic so the same crate is tested on desktop (`tools/plaud-probe/`) and imported into `firmware/`.
- **Track progress:** Update `.agents/plan.md` whenever a milestone is completed, a blocker is resolved, or an open decision is locked in.
- **De-risk hardware before buying/printing:** Do not finalize MCU (ESP32-S3 vs ESP32-C5) until Phase 1 verifies whether Plaud Note Wi-Fi Fast Transfer uses 2.4 GHz or 5 GHz. Do not finalize enclosure geometry until actual component dimensions are confirmed.

## Privacy & Safety Guardrails

- **Never commit secrets or personal data:** No Wi-Fi SSIDs/passwords, Plaud bind tokens/serials/keys, Cloudflare tokens, email API keys, or `.env`/`.dev.vars`/`secrets.h` files.
- **Never commit real recordings or captures:** Keep `.ogg`, `.opus`, `.wav`, `.mp3`, `.m4a`, and `.pcap`/`.pcapng` files out of git (covered by `.gitignore`).
- **Keep R2 private:** Recordings must never be exposed in a public R2 bucket; always use presigned URLs or authenticated Worker routes.
- **Hardware safety:** The Plaud 4-pin magnetic port is proprietary (5V / 0.5A); in the dock, only wire 5V + GND from a verified OEM magnetic head—never probe or guess data pin voltages blindly.
