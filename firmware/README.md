# plaud-dock Firmware (ESP32-C3 / ESP32-S3)

Rust (`esp-idf-svc` + `esp32-nimble`) firmware for the Plaud Note autonomous dock, reusing the shared [`tools/plaud-protocol/`](../tools/plaud-protocol/) crate.

Currently configured for **ESP32-C3 SuperMini** (Stage 1 bench prototype: BLE discovery → Handshake → `OpenWifiReq` → 2.4 GHz Wi-Fi Fast Transfer WebSocket `:8081` → streaming Opus frame verification).

## Local Configuration (Gitignored)

Copy `.env.example` to `.env` (never committed):

```bash
cp firmware/.env.example firmware/.env
```

- Leave `PLAUD_BIND_TOKEN` empty for **BLE scan-only discovery mode**.
- Set `PLAUD_BIND_TOKEN` to your Plaud `user_id` (same value as `tools/plaud-keys/bind_token.txt`) to run the full **BLE → Wi-Fi Fast Transfer** cycle.

## Build & Flash

Build inside `firmware/`:

```bash
cd firmware
cargo build --release
```

Flash & monitor on macOS (or wherever the ESP32-C3 SuperMini is plugged in over USB-C):

```bash
espflash flash firmware/target/riscv32imc-esp-espidf/release/plaud-dock --monitor
```

## ESP32-C3 SuperMini Controls

- **Onboard blue LED (`GPIO8`, active-low):** solid ON during an active sync cycle; 2 slow blinks on success; 5 rapid blinks on error.
- **Onboard `BOOT` button (`GPIO9`):** press while idle to trigger another Plaud sync cycle without resetting the board.
