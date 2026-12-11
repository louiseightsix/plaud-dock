# Firmware (ESP32-C3 SuperMini)

Rust (`esp-idf-svc` + `esp32-nimble`) firmware for the autonomous Plaud Note dock, importing the shared [`tools/plaud-protocol/`](../tools/plaud-protocol/) crate directly.

Defaults to the **ESP32-C3 SuperMini** (`riscv32imc-esp-espidf`), with a secondary `cargo build-esp32` alias for prototyping on a classic **ESP32 DevKit** (`xtensa-esp32-espidf`). Target-specific ESP-IDF settings live in `sdkconfig.defaults.esp32c3` / `sdkconfig.defaults.esp32` and board pinouts live in [`src/board.rs`](src/board.rs).

> **Protocol note:** The firmware currently implements **Protocol `10`** (plaintext BLE + Wi-Fi Fast Transfer, e.g., original Plaud Note `888` on `V0095`). Protocol `20` E2EE crypto is implemented in `tools/plaud-protocol/` but not yet wired into `firmware/src/ble.rs` / `wifi_transfer.rs`.

## Prerequisites (Rust + ESP-IDF Toolchain)

Install the Rust ESP toolchain tools once on your host machine:

```bash
# Required for ESP32-C3 (RISC-V) + ESP-IDF builds
rustup toolchain install nightly --component rust-src
cargo install ldproxy espflash

# Only needed if also building for classic Xtensa ESP32 DevKits:
# cargo install espup && espup install
```

Make sure `cmake`, `ninja`, `python3`, and `git` are available on `PATH` (used by `embuild` to fetch ESP-IDF `v5.3.3` automatically on first build).

## Configuration (`.env`, Gitignored)

Copy `.env.example` to `.env` before building (values are embedded at compile time by [`build.rs`](build.rs)):

```bash
cp firmware/.env.example firmware/.env
```

| Variable | Required | Description |
| --- | --- | --- |
| `PLAUD_BIND_TOKEN` | Yes (for sync) | Your Plaud `user_id` (from the Plaud app *Settings → About → tap logo 10 times*, or `tools/plaud-keys/bind_token.txt` after `plaud-probe provision`). Leave empty for BLE scan-only discovery mode. |
| `PLAUD_TARGET_SERIAL` | Optional | 18-char uppercase hex serial to lock onto a specific Plaud Note (leave blank for first Plaud seen). |
| `PLAUD_WIFI_PULL_LIMIT` | Optional | Max new recordings per cycle (`all` or blank = pull all, `0` = list only). |
| `HOME_WIFI_SSID` / `HOME_WIFI_PASS` | Yes (for cloud) | 2.4 GHz home Wi-Fi credentials used to upload buffered `.ogg` files. Leave blank for offline microSD-only mode. |
| `WORKER_UPLOAD_URL` | Yes (for cloud) | Deployed Worker `/upload` URL (e.g. `https://plaud-dock-worker.<subdomain>.workers.dev/upload`). |
| `WORKER_UPLOAD_TOKEN` | Yes (for cloud) | Same Bearer token configured as `INGEST_API_TOKEN` on the Cloudflare Worker. |
| `DEEP_SLEEP_AFTER_SYNC` | Recommended `1` | Set `1` for the assembled dock so the ESP32 sleeps after one sync cycle and lets the PMIC auto-shutoff to `0 µA`. Set `0` for bench debugging (stays awake and waits for `BOOT` button press). |
| `WIFI_TX_POWER_QDBM` | Optional | Max Wi-Fi TX power in `0.25 dBm` steps (defaults to `34` = `8.5 dBm` on ESP32-C3 SuperMini to avoid brownouts/RF issues on the small PCB antenna; `78` = `19.5 dBm` on ESP32 DevKit). |

## Build & Flash

### ESP32-C3 SuperMini (Default)

```bash
cd firmware
cargo build --release   # or: cargo build-c3
espflash flash target/riscv32imc-esp-espidf/release/plaud-dock --monitor
```

*(If the SuperMini doesn't enter bootloader mode automatically over USB, hold `BOOT` while tapping `RST`, then run `espflash`.)*

### Classic ESP32 DevKit (Optional Bench Target)

```bash
cd firmware
cargo build-esp32
espflash flash target/xtensa-esp32-espidf/release/plaud-dock --monitor
```

## Runtime Behavior & Pinouts

| Board | Target Triple | Status LED | Trigger Button | microSD (SPI) | Console | Default Wi-Fi TX Power |
| --- | --- | --- | --- | --- | --- | --- |
| **ESP32-C3 SuperMini** | `riscv32imc-esp-espidf` | `GPIO8` (active-low) | `BOOT` (`GPIO9`) | `SPI2`: `CS=10, SCK=6, MOSI=7, MISO=2` | Native USB Serial/JTAG | `34` (`8.5 dBm`) |
| **ESP32 DevKit** | `xtensa-esp32-espidf` | `GPIO2` (active-high) | `BOOT` (`GPIO0`) | `SPI3`: `CS=5, SCK=18, MOSI=23, MISO=19` | UART0 | `78` (`19.5 dBm`) |

- **Status LED:** Solid ON during an active sync cycle; 2 slow blinks on success; 5 rapid blinks on error.
- **Smart-skip & offline travel buffer:**
  - If every BLE-reported recording is already in `/sdcard/plaud/ledger.json`, the dock skips opening the Plaud Wi-Fi hotspot.
  - If no Plaud Note is nearby (or it is already synced) but unuploaded `.ogg` files remain on microSD from travel, the dock still joins home Wi-Fi and uploads them.
- **microSD layout (`/sdcard/plaud/`):**
  - `plaud_<session_id>.ogg` — Ogg Opus recording muxed on the fly from Plaud's 80-byte CELT Opus stream.
  - `ledger.json` — tracks pulled and uploaded `session_id`s for non-destructive incremental sync (never deletes files from the Plaud).
