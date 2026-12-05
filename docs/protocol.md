# Plaud Note Protocol Specification

> Status: **Phase 1 verified end-to-end on our real Plaud Note (`888`)! Pulled playable `.ogg` Opus audio at ~313 KB/s over 2.4 GHz Wi-Fi Fast Transfer (`tools/plaud-probe/`).**

## Why Wireless (BLE + Wi-Fi) Instead of USB?

Although the Plaud Note's proprietary 4-pin magnetic cable carries data pins and early firmware reportedly exposed USB mass storage ("U-disk") mode, newer Plaud firmware (v2.1+) disables raw USB file extraction over the magnetic port. In this dock, the OEM magnetic head is used strictly for **power (5V + GND)**, and all recording retrieval happens wirelessly.

## Public References

- [`roopen219/plaude-archiver`](https://github.com/roopen219/plaude-archiver) — Reverse-engineered BLE GATT protocol, protocol-20 RSA/ChaCha20 handshake, `PLAUD.AI` E2EE file decryption, and Issue #1 documenting the original **Plaud Note (`888`)** 9-byte serial and 80-byte per-frame ChaCha20 decryption.
- [`RemiPelloux/OpenPlod`](https://github.com/RemiPelloux/OpenPlod) — Local-first vault with a Rust `btleplug` BLE bridge and protocol tests.
- [`Plaud-AI/plaud-sdk-public`](https://github.com/Plaud-AI/plaud-sdk-public) (Apache-2.0) — Official SDK & reference app; confirms exact BLE `OpenWifiReq`/`OpenWifiRsp` framing and the full **Wi-Fi Fast Transfer WebSocket protocol**.

---

## 1. BLE Discovery & Device Identification

| Item | Value |
| --- | --- |
| Advertised Service UUID | `0x504C` (`"PL"`) |
| Command Service UUID (after connect) | `00001910-0000-1000-8000-00805f9b34fb` (`0x1910`) |
| Notify Characteristic (device → app) | `00002bb0-0000-1000-8000-00805f9b34fb` (`0x2BB0`) |
| Write Characteristic (app → device) | `00002bb1-0000-1000-8000-00805f9b34fb` (`0x2BB1`) |
| Battery Service / Level | `0x180F` / `0x2A19` |

### Manufacturer Data (`0x0059` Nordic on Original Plaud Note / `0x005D` on Note Pro)
Layout (with leading 2-byte company ID):
`[company u16 LE][n=2][project u16 LE][L=4][version 4B][S][serial, S bytes][proto_ver u16 LE @ offset 20]`
- Model codes (first 3 digits of uppercase-hex serial): **`888` = Plaud Note**, `881` = Note Pro, `880` = NotePin, `882` = NotePin S, `860` = Plaud One.
- **Verified on our Plaud Note (`888`, 2026-12-04):**
  - Company ID `0x0059`, 9-byte serial (`S = 9`, 18 hex chars starting with `888`).
  - Firmware **`V0095`** (`56 5f 00 00` = `'V'` + `95`), `protocol_version = 10` (`0x000A` at offset 18–19 after company ID → **plaintext BLE**, no protocol-20 RSA pre-handshake needed).
  - `HandShakeRsp`: `port_version=10`, `channels=1`, `wifi_supported=true`, `ogg_audio=false` (bare 80-byte Opus frames wrapped in Ogg).
  - `OpenWifiReq` (cmd `10`) succeeded (`010a0000`, status `0`), opening a **2.4 GHz** hotspot using the fallback credentials (`SSID = "PLAUD" + last4(serial)`, `password = last8(serial)`).
  - Plaud Note (`192.168.84.1`) connected outbound to our WebSocket server on port `8081` and completed `SayHello` → `Handshake` → `GetFileList` → `FileSync` (~313 KB/s).
- **Firmware upgrade policy:**
  - **Recommended: stay on `V0095` (protocol `10`).** Newer original-Note firmwares mainly add press-to-highlight bookmarks and on-device E2EE (Protocol `20`) while tightening restrictions (v2.1/v2.2+ disabled USB mass storage / raw access). Most major Plaud features live in their cloud/app rather than device firmware, and avoiding the official app prevents unwanted auto-updates.
  - **Forward compatibility:** If the device is ever upgraded to Protocol `20`, `tools/plaud-protocol/` already implements the RSA-2048 pre-handshake, ChaCha20-Poly1305 BLE/Wi-Fi session cipher, and `PLAUD.AI` `segment_size = 80` decryption (re-run `plaud-probe provision` once after upgrading if the app rotates the E2EE keypair). Protocol `30` (ECC `0xFE30`, currently Plaud One) is not yet implemented.
- Protocol version (`proto_ver`):
  - `< 20`: Plaintext BLE protocol (**our Plaud Note uses `10`**).
  - `20`: RSA-2048 pre-handshake + ChaCha20-Poly1305 session (newer firmware / Note Pro `881`).
  - `30`: ECDH P-256 (`0xFE30`) + AES-GCM / ChaCha20-Poly1305 (Plaud One).

---

## 2. Offline Key Material (One-Time Provisioning)

For protocol 20, the dock needs three static credentials tied to the owner's Plaud account/device. Because the SN signature has no nonce, **once provisioned once, the dock runs 100% offline forever without contacting Plaud's servers again**:

1. **`bindToken`**: Owner's Plaud `user_id`, right-padded with ASCII `'0'` to 32 bytes (can be copied from the Plaud app: *Settings → About → tap logo 10 times*).
2. **`sn_signature` (256 bytes)**: Static RSA-2048 signature over the device serial from `POST /device-app/device/sn-sign` (`{"sns": ["<serial>"]}`).
3. **`user_rsa_private.pem` / `user_rsa_public.pem`**: Owner's RSA-2048 E2EE keypair from `POST /device-app/e2ee/gen_key`.

---

## 3. BLE Wire Protocol (Little-Endian Throughout)

- **App → Device command:** `[0x01][cmd u16 LE][params]`
- **Device → App packet:** byte 0 = packet type (`1` = command response, `2` = recording data, `4` = speed test, `5` = device log).

### Protocol-20 Pre-Handshake Unlock (Before Cmd 1)
1. Subscribe to notifications on `0x2BB0`.
2. Send `sn_signature` as raw chunks on `0x2BB1` (no `0x01` prefix):
   `[0xFE10 u16 LE][total u8][index u8][<= 100 bytes]`
3. *(First bind only)* If device replies `0xFE11`, send `user_rsa_public.pem` the same way using opcode `0xFE12`.
4. Device sends 256-byte RSA-encrypted session secret in `0xFE12` chunks: `[0xFE12 u16 LE][total u8][index u8][slice]`.
5. Reassemble in index order and decrypt with `user_rsa_private.pem` (RSA PKCS#1 v1.5):
   - `[0..32]`: `key` (32 bytes)
   - `[32..44]`: `nonce` (12 bytes, fixed for session)
   - `[44..56]`: `aad` (12 bytes)
   - `[56..]`: verification ciphertext — must decrypt under `ChaCha20-Poly1305(key, nonce, aad)` to ASCII `"PLAUD.AI"`.
6. Every subsequent BLE packet in both directions is encrypted as:
   `ChaCha20-Poly1305(key, fixed_nonce, aad)` over `[seq u32 LE || plaintext]` (`ciphertext || 16-byte tag`).
   - App `tx_seq` starts at `1` and pre-increments (first encrypted packet uses `seq = 2`).
   - Drop received packets with `rx_seq <= last_rx_seq`.

### Core BLE Commands

| Cmd | Name | Request Params | Response / Notes |
| --- | --- | --- | --- |
| `1` | `Handshake` | `[0x02, 0x00, P (0 first, 1 after cmd 2)][token (32 ASCII)]` | `[status @3][proto_ver u16 @4..5][tz @6][tz_min @7][channels @8][wifi @9][no_ns_agc @10][ogg @11]` |
| `2` | `GetSsn` | *(device-initiated prompt during handshake)* | Reply by resending `Handshake` with `P = 1` |
| `6` | `GetStorage` | none | Free / used storage info |
| `9` | `GetBattery` | none | Charging flag + battery % |
| `10` | **`OpenWifiReq`** | **none (`[0x01][0x0A 0x00]`)** | **`[status @3][ssid_len u8][ssid UTF-8][pass_len u8][pass UTF-8]`** (see §4) |
| `19` | `DeviceEvent` | Ack `[type u16][seq u16]` if `needAck == 1` | Unsolicited event pushes (filter out of command replies) |
| `26` | `GetRecSessions` | `[now u32][start_session u32][flag u8]` | `[req_ts @3..6][total u16 @7..8][offset u16 @9..10][entries @11..]` (10 B/entry for proto ≥ 7: `session_id u32`, `size u32`, `tz u8`, `scene u8`) |
| `28` | `SyncFileStart` | `[session_id u32][start_offset u32][end_offset u32]` | Head `[session u32][status u8]`, then type-2 chunks `[0x02][session_id u32][offset u32][len u8][data]`, ending at `offset == 0xFFFFFFFF` or tail cmd `29` |
| `29` | `SyncFileStop` | none | Reply cmd `30`; call + wait ~1.5 s before `OpenWifiReq` |
| `30` | `DeleteFile` | `[session_id u32]` | Reply cmd `31` (**off by default** — never delete until verified) |

---

## 4. Wi-Fi Fast Transfer Protocol

### Step-by-Step Sequence
1. **Save BLE session keys:** Copy `(key, nonce, aad)` and current BLE `tx_seq` (`wifi_tx_seq = ble_tx_seq`, `wifi_rx_seq = 0`) before opening Wi-Fi.
2. **Ensure BLE is idle:** If any BLE sync was running, send `SyncFileStop` (cmd `29`) and wait ~1.5 s (otherwise `OpenWifiReq` fails with busy).
3. **Open hotspot over BLE:** Send `OpenWifiReq` (cmd `10`, no payload).
   - `OpenWifiRsp` status codes: `0` = OK, `1` = Wi-Fi unavailable, `2` = already opened, `3` = device busy, `4` = low battery.
   - Extracts `wifiName` (SSID) and `wifiPassword` from response. Fallback derivation if omitted: `SSID = "Plaud" + last4(serial)`, `password = last8(serial)`.
   - The Plaud drops BLE once its hotspot comes up to free the radio.
4. **Join hotspot & start local WebSocket server on TCP port `8081`:**
   - **Important role reversal:** The **dock/host** connects to the Plaud's Wi-Fi AP and **listens as a WebSocket server on port `8081`**.
   - The **Plaud Note connects outbound** as a WebSocket client to the dock/host on port `8081`.
5. **Exchange encrypted binary WebSocket frames** (reusing BLE session keys).

### WebSocket Frame Format (Little-Endian)

Unencrypted inner PDU (8-byte header + UTF-8 JSON + optional trailing binary):
```text
Offset  Size  Field
0       3     pdu_size (24-bit unsigned LE, total unencrypted frame length)
3       1     pdu_version (1)
4       2     msg_type (u16 LE)
6       2     json_size (u16 LE)
8       J     JSON payload (UTF-8, J = json_size bytes)
8+J     B     Optional binary payload (used in types 11 and 13)
```

### WebSocket Encryption Envelope (Protocol ≥ 20)
- **Outgoing (host → device):** Prepend `tx_seq u32 LE` (continuing from BLE `tx_seq`, incrementing each message) to the encoded PDU, then AEAD-encrypt with `(key, fixed_nonce, aad)` using **ChaCha20-Poly1305** (or AES-GCM on ECC/AES devices). Send raw `ciphertext || tag` as a binary WebSocket message.
- **Incoming (device → host):** Check `u16 LE` at bytes `4..6`; if `> 200` and session keys are present, AEAD-decrypt the full binary WebSocket payload, verify/track leading `rx_seq u32 LE`, and strip the 4-byte sequence prefix to obtain the inner PDU.

### WebSocket Message Types

| Type | Direction | Name | JSON Payload | Trailing Binary |
| --- | --- | --- | --- | --- |
| `0` | Dev → Host | `UniversalError` | `{"code": ..., "message": "..."}` | none |
| `2` | Dev → Host | `SayHello` | `{"sn": "...", "version": "...", "token": "...", "pVer": N}` | none |
| `1` | Host → Dev | `HandshakeReq` | `{"token": "<32-char padded bindToken>", "stamp": <unix_sec>}` | none |
| `1` | Dev → Host | `HandshakeRsp` | `{"status": 0, "session": "..."}` | none |
| `3` | Dev → Host | `HeartbeatPing` | `{"battery": %, "charging": 0\|1, "voltage": mV}` | none |
| `3` | Host → Dev | `HeartbeatPong` | `{"stamp": <unix_sec>}` | none |
| `4` | Dev → Host | `WifiClose` | `{"reason": "..."}` | none |
| `11` | Host → Dev | `GetFileListReq` | `{"uid": <u64>, "start": 0, "single": 0}` | none |
| `11` | Dev → Host | `FileListRsp` | `{"status": 0, "count": N, "uid": ..., "offset": ...}` | `N × 10` bytes: `[session_id u32][size u32][attrs u16]` |
| `12` | Host → Dev | `FileSyncReq` | `{"session": <sid>, "scene": <scene>, "start": <off>, "end": <end>}` | none |
| `12` | Dev → Host | `FileSyncStatus` | `{"status": 0, "session": <sid>, "total": <bytes>}` | none |
| `13` | Dev → Host | `FileSyncContent` | `{"session": <sid>, "offset": <off>, "length": L, "last": 0\|1}` | `L` bytes of raw recording data |
| `14` | Dev → Host | `FileDeleteRsp` | `{"session": <sid>, "status": 0}` | none |
| `15` | Host → Dev | `FileSyncStop` | *(stop in-flight transfer)* | none |

---

## 5. Recording Decryption & Ogg Opus Wrapping

Both BLE and Wi-Fi Fast Transfer return the raw on-device `PLAUD.AI` encrypted file (little-endian 512-byte header):

| Offset | Size | Field |
| --- | --- | --- |
| `0` | 8 | Magic `"PLAUD.AI"` |
| `8` | 2 | `version` (`1` = RSA-2048 wrapped key; `2` = ECDH P-256) |
| `10` | 2 | `header_size` (`512`) |
| `12` | 4 | `crc` |
| `16` | 32 | `user_id` |
| `48/50/52` | 2 each | `file_type`, `channel`, `encrypt_type` |
| `54` | 4 | `duration` (seconds) |
| `58` | 16 | `file_uuid` |
| `128` | 4 | ChaCha20 start `counter` (`u32`) |
| `132` | 12 | ChaCha20 `nonce` |
| `144` | 4 | `segment_size` (`u32`): **`80` on original Plaud Note**, `0` on Note Pro |
| `256` | 256 | `key_cipher` (RSA PKCS#1 v1.5 encrypted 32-byte content key) |

### Decryption Algorithm (Version 1)
1. RSA PKCS#1 v1.5 decrypt `data[256..512]` with `user_rsa_private.pem`; take the last 32 bytes as `content_key`.
2. Decrypt `body = data[header_size..]` with plain **ChaCha20 (RFC 8439, no Poly1305)**:
   - If `segment_size == 0` (Note Pro): decrypt entire body as one stream starting at `counter` → result is already an Ogg Opus file (`OggS`).
   - If `segment_size > 0` (**original Plaud Note: `80`**): decrypt each `segment_size`-byte chunk independently with block counter reset to `0` and the same `nonce`. Each 80-byte decrypted frame is a bare **20 ms mono CELT wideband Opus frame** (TOC byte `0xB8` or `0xB9`).
3. Wrap bare 80-byte Opus frames into an **Ogg Opus** container:
   - `OpusHead`: version `1`, channels `1`, pre-skip `312`, input sample rate `16000`, output gain `0`, mapping family `0`.
   - `OpusTags`: vendor string + 0 user comments.
   - Audio pages: 1 Opus frame per packet, 50 frames (1 s) per Ogg page, granule increment `+960` per frame (at 48 kHz), standard Ogg CRC-32 (`0x04C11DB7`, non-reflected, init `0`).

---

## Verification Checklist (Hardware Tests on Our Plaud Note) ✅

- [x] Map BLE GATT UUIDs, packet framing, protocol-20 unlock, and `PLAUD.AI` decryption from public references
- [x] Map Wi-Fi Fast Transfer (`OpenWifiReq` cmd 10 + WebSocket port `8081` framing & encryption) from official SDK
- [x] Scan our real Plaud Note (`888`) over BLE — confirmed `proto_ver=10` (plaintext), 9-byte serial, `wifi_supported=true`, `ogg_audio=false`
- [x] Provision one-time offline key material (`bindToken`, `sn_signature`, RSA keypair) locally (gitignored)
- [x] Verify `OpenWifiReq` (cmd 10) → confirmed **2.4 GHz** hotspot (`Plaud<last4>` / `<last8>`) → verified outbound WebSocket `:8081` handshake & file list from `192.168.84.1`
- [x] Pull a real recording over Wi-Fi Fast Transfer (~313 KB/s) → bare 80-byte Opus frames wrapped into valid playable `.ogg` (`valid_ogg=true`, audio verified!)
- [x] Confirm non-destructive sync tracking by `session_id` (skips already-pulled `plaud_<session_id>.ogg` without deleting files from the Plaud Note)
