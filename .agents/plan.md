# Project Plan & Progress Tracker

> Keep this file updated as tasks complete, decisions lock in, or new blockers emerge.

**Current Phase:** Phase 2 — Cloudflare Backend (scaffolded & unit-tested; ready for real-recording test & deploy) + Phase 3 — Electronics & Firmware (Stage 1 ESP32-C3 Wi-Fi Fast Transfer verified) + Phase 4 — Draft v0.2 CAD built (lengthwise Nokia BL-5C + spring contact pocket)

**Current BOM Blocker (next bench task):**
1. Measure Plaud Note power draw on 5 V when already fully charged (~100% green LED & ~99% re-dock after a quick note) → locks in Option A vs. Option B power/trigger circuit.

---

## Phase 0 — Repository & Design Baseline ✅

- [x] Initialize monorepo directory layout (`docs/`, `tools/`, `cloud/`, `firmware/`, `hardware/`)
- [x] Configure `.gitignore` (secrets, audio captures, Rust/Node/Python/ESP-IDF/KiCad build artifacts)
- [x] Document initial architecture, protocol research, and draft BOM (`docs/`)
- [x] Lock in firmware stack: **Rust (`esp-idf-svc`)**
- [x] Lock in CAD stack: **Python (`build123d`)**
- [x] Add `AGENTS.md` and `.agents/plan.md`

---

## Phase 1 — Plaud Note Protocol Spike (`tools/plaud-probe/`) ✅

*Goal: Pull a real `.ogg` recording from the Plaud Note on a laptop and verify Wi-Fi Fast Transfer requirements before ordering ESP32 hardware.*

- [x] Inspect public protocol references (`OpenPlod`, `plaude-archiver`, `Plaud-AI/plaud-sdk-public`) and update `docs/protocol.md` with exact GATT UUIDs, packet framing, crypto, and Wi-Fi Fast Transfer WebSocket protocol
- [x] Build shared platform-agnostic Rust protocol crate (`tools/plaud-protocol/`) + desktop CLI (`tools/plaud-probe/` using `btleplug` + WebSocket server on port `8081`)
- [x] Verify BLE scan, protocol version (`10`, plaintext BLE), and handshake on the real Plaud Note (`888`)
- [x] Verify `OpenWifiReq` (cmd `10`) and confirm Plaud Note hotspot is **2.4 GHz** → **ESP32-S3 locked in!**
- [x] Verify outbound Wi-Fi Fast Transfer WebSocket (`192.168.84.1` → `:8081`) handshake and file list query
- [x] Pull a real recording over Wi-Fi Fast Transfer (~313 KB/s) and verify clean, playable `.ogg` Opus output (`valid_ogg=true`)
- [x] Confirm non-destructive sync tracking by `session_id` (incremental skip of existing `plaud_<session_id>.ogg`, never deletes files from Plaud)

**Unblocked:** MCU selection locked in as **ESP32-S3** (2.4 GHz Wi-Fi + BLE 5). Phase 1 complete!

---

## Phase 2 — Cloudflare Backend (`cloud/`)

*Goal: Working cloud pipeline tested end-to-end with a real `.ogg` recording from Phase 1.*

- [x] Lock in private R2 link strategy: **HMAC-SHA256 signed Worker download route** (`GET /recordings/:key?exp=...&sig=...`, HTTP `Range` support)
- [x] Lock in email provider (**Resend** HTTP API) and pluggable STT architecture (**Workers AI Whisper / Deepgram Nova-3 / external Parakeet** via `STT_PROVIDER`)
- [x] Scaffold Wrangler TypeScript project in `cloud/` (`wrangler.jsonc`, R2 binding, Workflow binding, Workers AI binding, `.dev.vars.example`)
- [x] Implement authenticated upload Worker (`POST /upload` → stream to private R2 → deduplicate → enqueue Workflow → immediate `200 OK`)
- [x] Implement `TranscribeRecordingWorkflow` (R2 read → transcribe → persist `.txt`/`.json` to R2 → sign private link → Resend email)
- [x] Verify TypeScript typecheck, Vitest unit tests (5/5), and Wrangler bundle dry-run
- [ ] Create R2 bucket, set Cloudflare secrets, deploy, and end-to-end test with a real Plaud `.ogg` file

---

## Phase 3 — Electronics & ESP32 Firmware (`firmware/`, `hardware/electronics/`)

*Goal: Breadboarded electronics + reliable autonomous sync & charging firmware.*

- [ ] Bench-test Plaud Note charging current & BLE wake (USB power meter: current draw at low %, ~98–100%, green-LED full, plug-in spike; confirm if 5V wakes idle BLE) → decide **charge-current auto-wake PMIC** vs **Hall sensor + switched 5V boost**
- [ ] Finalize BOM in `docs/bom.md` (MCU, SPI microSD breakout, 1000–1500 mAh LiPo, power/trigger circuit, spare OEM magnetic cable)
- [ ] Document pinout & wiring diagram in `hardware/electronics/`
- [ ] Breadboard & verify power architecture (3.3V deep-sleep draw, Hall-sensor wake, switched 5V Plaud charging)
- [x] Scaffold `firmware/` (`esp-idf-svc` + `esp32-nimble` Rust project) importing shared `plaud-protocol` crate (Stage 1 bench prototype compiled for **ESP32-C3 SuperMini**: BLE discovery → Handshake → `OpenWifiReq` → NimBLE teardown → 2.4 GHz Wi-Fi Fast Transfer `:8081` WebSocket streaming check)
- [x] Flash & hardware-test Stage 1 BLE + Wi-Fi Fast Transfer firmware on the **ESP32-C3 SuperMini** against the real Plaud Note — **VERIFIED END-TO-END!** Pulled 30,400 B recording in `0.11 s` (**260.1 KB/s**), verified bare 80-byte CELT Opus frames (`0xB8`/`0xB9`), `193 KB` free heap remaining!
- [ ] Implement microSD storage + local sync ledger (avoiding duplicate pulls/uploads)
- [ ] Implement full state machine: wake → charge enable → BLE handshake → Wi-Fi Fast Transfer pull to SD → home Wi-Fi upload to Worker → sleep
- [ ] Measure real battery life & end-to-end sync timing

**Unblocks:** Final physical dimensions for Phase 4.

---

## Phase 4 — 3D-Printed Enclosure (`hardware/enclosure/`)

*Goal: Credit-card-footprint (~85.6 × 54.1 mm) printable enclosure housing all verified hardware.*

- [x] Lock in mechanical choices in `docs/bom.md` (bare Plaud fit, shallow `1.8 mm` recessed tray w/ twin finger scoops, 4× bottom M2 countersunk screws, USB-C only external port)
- [x] Set up `build123d` Python environment in `hardware/enclosure/` (`uv` + Python 3.12 + automated B-Rep interference checks + Z-buffer studio preview renderer)
- [x] Model parametric enclosure (`bottom_tub`, `top_tray`, `mag_retainer`, `60.1 × 91.6 × 17.4 mm`, support-free 2-piece split) — updated to **v0.2** with verified lengthwise **Nokia BL-5C** (`53.3 × 33.9 × 5.7 mm`) bay + integrated 2-channel leaf-spring contact carrier (anti-short divider, top hook-in slots & flat glue faces), zero B-Rep interference, `.step`/`.stl` + preview renders
- [ ] Capture caliper measurements of remaining finalized parts (OEM magnetic head, BL-5C `+`/`-` pad offset & leaf-spring contact width, final PMIC/MCU/microSD PCBs) and update `# [DRAFT_ESTIMATE]` values in `hardware/enclosure/src/params.py`
- [ ] Test-print fit checks (`top_tray` first for Plaud & magnetic head alignment) and iterate tolerances
- [ ] Final assembly & end-to-end field test

---

## Decision Log

| Date | Decision | Rationale |
| --- | --- | --- |
| 2026-12-04 | Wireless sync (BLE + Wi-Fi Fast Transfer), power-only magnetic head | Plaud firmware v2.1+ disables USB mass storage over the 4-pin magnetic port |
| 2026-12-04 | Firmware in Rust (`esp-idf-svc`) | Full ESP-IDF NimBLE/Wi-Fi/crypto control + shared Rust protocol crate across desktop probe and ESP32 |
| 2026-12-04 | Enclosure CAD in Python `build123d` | True B-Rep fillets/snap-fits, git-friendly parametric code, exports both `.step` and `.stl` |
| 2026-12-04 | 3.3V LDO + GPIO-switched 5V boost *(baseline; being compared against Option A auto-wake PMIC)* | Baseline avoids IP5306 ~99% wake misses and USB-C quirks; pending USB power-meter bench test against an auto-wake power-bank PMIC (see `docs/architecture.md`) |
| 2026-12-04 | Lock in **ESP32-S3** (e.g., Seeed XIAO ESP32S3) | Phase 1 verified Plaud Note (`888`) Wi-Fi Fast Transfer hotspot is **2.4 GHz** and BLE is protocol `10` (plaintext) |
| 2026-12-04 | HMAC-SHA256 signed Worker download route + Resend + pluggable STT | Keeps R2 100% private with HTTP Range playback, zero S3 credentials needed, supports Whisper / Nova-3 / external Parakeet via `STT_PROVIDER` |
| 2026-12-04 | Stay on Plaud Note firmware `V0095` (protocol `10`) | Verified ~313 KB/s 2.4 GHz Wi-Fi Fast Transfer with zero crypto overhead on ESP32 and no risk of future firmware lock-in; `plaud-protocol` still retains full Protocol `20` support if ever upgraded |
| 2026-12-05 | **Bare Plaud Note** fit; cord-free portable drop-on dock | Day-to-day carry is bare Plaud; dock sits untethered on desk/nightstand/table & travels easily; taking Plaud off before recording is expected |
| 2026-12-05 | **Nokia BL-5C** (`53.3 × 33.9 × 5.7 mm`, 3.7 V / ~1020 mAh) | On-hand & flat (not swollen); standard 4.2 V Li-ion charger compatible, keeps dock slim (~17 mm); lengthwise placement fits the `55.3 × 86.8 mm` cavity with contacts facing the `+Y` PMIC bay |
