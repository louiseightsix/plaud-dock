# plaud-probe

Host-side Phase 1 CLI for testing the **Plaud Note (`888`)** BLE and Wi-Fi Fast Transfer protocols before porting to ESP32.

Protocol framing, protocol-20 RSA/ChaCha20-Poly1305 session crypto, Wi-Fi WebSocket PDUs, and `PLAUD.AI` decryption live in the shared platform-agnostic crate [`../plaud-protocol/`](../plaud-protocol/), which `firmware/` will import directly.

## Quick Start (Run on Your macOS/Linux Host with Bluetooth & Wi-Fi)

```bash
cd tools
cargo test                                # Run protocol unit tests anywhere
cargo build --release -p plaud-probe      # Build the CLI
```

### 1. Scan for Your Plaud Note
Make sure your Plaud Note is awake and **not** actively connected to the Plaud phone app:
```bash
cargo run -p plaud-probe -- scan
```
Note the **serial** (18 hex chars starting with `888` on original Plaud Note) and **protocol_version** (likely `20`).

### 2. One-Time Offline Key Provisioning (If Protocol ≥ 20)
Sign into `web.plaud.ai`, open DevTools → Application → Cookies, and copy the `pld_ut` JWT value:
```bash
cargo run -p plaud-probe -- provision \
  --user-token "<pld_ut>" \
  --serial "<SERIAL_FROM_SCAN>" \
  --out ./plaud-keys
```
This saves your static SN signature, RSA-2048 keypair, and `bind_token` in `./plaud-keys/` (gitignored). You will not need Plaud's cloud again.

### 3. List Recordings Over BLE
```bash
cargo run -p plaud-probe -- list --keys ./plaud-keys
```

### 4. Pull a Recording Over BLE
```bash
cargo run -p plaud-probe -- pull-ble --keys ./plaud-keys --limit 1 --out ./plaud-out
```

### 5. Test Wi-Fi Fast Transfer (and Verify 2.4 GHz vs 5 GHz!)
```bash
cargo run -p plaud-probe -- pull-wifi --keys ./plaud-keys --limit 1 --out ./plaud-out
```
When `pull-wifi` prints the Plaud hotspot **SSID & password**, connect your computer to that Wi-Fi network (and on macOS, Option-click the Wi-Fi menu bar icon to check whether the channel is **2.4 GHz** or **5 GHz**!). The Plaud Note will automatically connect to `plaud-probe`'s local WebSocket server on port `8081` and transfer the recording.
