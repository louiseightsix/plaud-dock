# AGENTS.md

Guidance for AI coding agents working on **plaud-dock**.

## Project Overview

**plaud-dock** is a custom 3D-printed, battery-powered charging and autonomous wireless offload dock for the **Plaud Note** AI voice recorder:
- **Enclosure (`hardware/enclosure/`):** Parametric Python `build123d` 2-piece enclosure (`60.1 × 92.6 × 21.4 mm`) housing an ESP32-C3 SuperMini, SPI microSD breakout, removable Nokia BL-5C Li-ion battery with leaf-spring contacts, single USB-C power-bank PMIC (`0 µA` auto-shutoff), tactile side `KEY` wake button, and a flush-mounted OEM 4-pin magnetic charging head (**5 V + GND only**).
- **Firmware (`firmware/`):** Rust (`esp-idf-svc` + `esp32-nimble`) on **ESP32-C3 SuperMini**. Wakes on Plaud drop-in (PMIC load auto-wake) or side `KEY` press → checks microSD `ledger.json` over BLE (smart-skip) → pulls new recordings over 2.4 GHz Wi-Fi Fast Transfer and muxes `.ogg` files onto microSD → joins home Wi-Fi → streams pending `.ogg` files to the Cloudflare Worker → enters deep sleep (`DEEP_SLEEP_AFTER_SYNC=1`) so the PMIC cuts 5 V to `0 µA` once the Plaud finishes charging.
- **Cloud (`cloud/`):** Cloudflare Worker streams authenticated uploads to private **R2** → triggers an async **Cloudflare Workflow** → transcribes via **Workers AI Whisper**, **Deepgram Nova-3**, or external **Parakeet** → emails the transcript and an HMAC-SHA256 signed private playback/download link (SMTP over `cloudflare:sockets` or Resend).

## Repository Layout & Stacks

| Path | Purpose | Stack |
| --- | --- | --- |
| `docs/` | Architecture, Plaud protocol spec, BOM | Markdown |
| `tools/plaud-protocol/` | Shared platform-agnostic Plaud protocol & Ogg Opus crate | Rust |
| `tools/plaud-probe/` | Host-side BLE & Wi-Fi Fast Transfer test/provisioning CLI | Rust (`btleplug`, `plaud-protocol`) |
| `cloud/` | Ingest Worker, R2, Workflows transcription, email | TypeScript / Cloudflare Wrangler |
| `firmware/` | ESP32-C3 SuperMini dock firmware | Rust (`esp-idf-svc`, `esp32-nimble`, `plaud-protocol`) |
| `hardware/enclosure/` | Parametric 3D-printable enclosure (`.step` + `.stl`) | Python (`build123d`) |
| `hardware/electronics/` | Wiring diagram, pinouts, mechanical assembly order | Markdown |

## Key Documentation

Read before making design or implementation changes:
- `docs/architecture.md` — end-to-end flow, power/wake design, ESP32 state machine, Cloudflare pipeline.
- `docs/protocol.md` — Plaud Note BLE & 2.4 GHz Wi-Fi Fast Transfer protocol, Protocol 10 vs. 20 details, Ogg Opus framing.
- `docs/bom.md` — finalized BOM, Plaud dimensions, verified electrical specs, mechanical hardware.
- `hardware/electronics/README.md` — wiring diagram, SPI2 microSD pinout, assembly order.

## Working Conventions

- **Keep toolchains isolated:** Never mix Rust, Node/Wrangler, and Python dependencies at the repo root; keep manifests inside `tools/`, `firmware/`, `cloud/`, and `hardware/enclosure/`.
- **Share Plaud protocol logic in Rust:** Keep protocol framing, Ogg Opus muxing, and cryptography platform-agnostic in `tools/plaud-protocol/` so both `tools/plaud-probe/` and `firmware/` share the same tested implementation.
- **Keep CAD interference-free:** After modifying `hardware/enclosure/src/`, run `hardware/enclosure/build.py` to verify all B-Rep interference checks pass (`0.00 mm³`) and regenerate `exports/`. Keep `exports/_ghosts/` untracked.
- **Keep tests self-contained:** Never depend on local gitignored recordings or credentials in unit/E2E tests (`cloud/` uses synthetic Ogg Opus fixtures; `tools/` uses unit tests).

## Privacy & Safety Guardrails

- **Never commit secrets or personal data:** No Wi-Fi SSIDs/passwords, Plaud bind tokens/serials/keys, Cloudflare tokens, email addresses/passwords, or `.env`/`.dev.vars`/`secrets.h` files.
- **Strip image metadata:** Always strip EXIF/GPS metadata from any photos before committing them to `photos/`.
- **Never commit real recordings or captures:** Keep `.ogg`, `.opus`, `.wav`, `.mp3`, `.m4a`, and `.pcap`/`.pcapng` files out of git (covered by `.gitignore`).
- **Keep R2 private:** Recordings must never be exposed in a public R2 bucket; always use authenticated Worker routes or HMAC-signed time-limited URLs.
- **Hardware safety:** The Plaud 4-pin magnetic port is proprietary (5 V / 0.5 A); only wire `5V + GND` from a verified OEM magnetic head—never connect or blindly probe data pins.
