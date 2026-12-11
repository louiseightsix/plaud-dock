# plaud-probe

Host-side Rust CLI for inspecting a **Plaud Note** over BLE, provisioning offline Protocol-20 keys, and testing BLE or 2.4 GHz Wi-Fi Fast Transfer directly from a macOS/Linux laptop.

Protocol framing, Protocol-20 RSA/ChaCha20-Poly1305 session crypto, Wi-Fi WebSocket PDUs, and `PLAUD.AI` decryption live in the shared platform-agnostic crate [`../plaud-protocol/`](../plaud-protocol/), which [`firmware/`](../../firmware/) imports directly.

## Build & Test

```bash
cd tools
cargo test                                # Run protocol unit tests anywhere
cargo build --release -p plaud-probe      # Build the CLI
```

## Usage

### 1. Scan for Your Plaud Note

Make sure your Plaud Note is awake and **not** actively connected to the Plaud phone app:

```bash
cargo run -p plaud-probe -- scan
```

Note the **serial** (18 hex chars starting with `888` on original Plaud Note) and **`protocol_version`** (`10` = plaintext, `20` = RSA/ChaCha20 E2EE).

### 2. Provision Offline Keys / Retrieve `bindToken`

For Protocol `10`, you only need your Plaud `user_id` (`bindToken`, also viewable in the Plaud app under *Settings → About → tap logo 10 times*). For Protocol `20`, run one-time offline provisioning to fetch your static SN signature and RSA-2048 keypair:

Sign into `web.plaud.ai`, open DevTools → Application → Cookies, and copy the `pld_ut` JWT value:

```bash
cargo run -p plaud-probe -- provision \
  --user-token "<pld_ut>" \
  --serial "<SERIAL_FROM_SCAN>" \
  --out ./plaud-keys
```

This writes `bind_token.txt`, `sn_signature.json`, and your RSA keypair into `./plaud-keys/` (gitignored). You will not need Plaud's servers again.

### 3. List Recordings Over BLE

```bash
cargo run -p plaud-probe -- list --keys ./plaud-keys
```

### 4. Pull Recordings Over BLE

```bash
cargo run -p plaud-probe -- pull-ble --keys ./plaud-keys --limit 1 --out ./plaud-out
```

### 5. Pull Recordings Over 2.4 GHz Wi-Fi Fast Transfer

```bash
cargo run -p plaud-probe -- pull-wifi --keys ./plaud-keys --limit 1 --out ./plaud-out
```

When `pull-wifi` prints the Plaud hotspot **SSID & password**, join that Wi-Fi network from your laptop. The Plaud Note connects outbound to `plaud-probe`'s local WebSocket server on port `8081` and streams recordings into `./plaud-out/` as playable `.ogg` Opus files (non-destructive; never deletes files from the Plaud).
