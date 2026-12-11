# Plaud Note Protocol Specification

Technical reference for communicating with the **Plaud Note** over BLE GATT and 2.4 GHz Wi-Fi Fast Transfer.

## Why Wireless (BLE + Wi-Fi) Instead of USB?

Although the Plaud Note's proprietary 4-pin magnetic cable carries data pins and early firmware exposed USB mass storage ("U-disk") mode, newer Plaud firmware (v2.1+) disables raw USB file extraction over the magnetic port. This dock uses the OEM magnetic head strictly for **power (5 V + GND)** and pulls all recordings wirelessly.

## Public References

- [`roopen219/plaude-archiver`](https://github.com/roopen219/plaude-archiver) — Reverse-engineered BLE GATT protocol, Protocol-20 RSA/ChaCha20 handshake, `PLAUD.AI` E2EE file decryption, and documentation of the original Plaud Note (`888`) 9-byte serial and 80-byte per-frame ChaCha20 decryption.
- [`RemiPelloux/OpenPlod`](https://github.com/RemiPelloux/OpenPlod) — Local-first vault with a Rust `btleplug` BLE bridge and protocol tests.
- [`Plaud-AI/plaud-sdk-public`](https://github.com/Plaud-AI/plaud-sdk-public) (Apache-2.0) — Official SDK & reference app documenting BLE `OpenWifiReq`/`OpenWifiRsp` framing and the Wi-Fi Fast Transfer WebSocket protocol.

---

## 1. BLE Discovery & Device Identification

| Item | Value |
| --- | --- |
| Advertised Service UUID | `0x504C` (`"PL"`) |
| Command Service UUID (after connect) | `00001910-0000-1000-8000-00805f9b34fb` (`0x1910`) |
| Notify Characteristic (device → host) | `00002bb0-0000-1000-8000-00805f9b34fb` (`0x2BB0`) |
| Write Characteristic (host → device) | `00002bb1-0000-1000-8000-00805f9b34fb` (`0x2BB1`) |
| Battery Service / Level | `0x180F` / `0x2A19` |

### Manufacturer Data (`0x0059` Nordic on Original Plaud Note / `0x005D` on Note Pro)

Layout (including leading 2-byte company ID):
`[company u16 LE][n=2][project u16 LE][L=4][version 4B][S][serial, S bytes][proto_ver u16 LE @ offset 20]`

- **Model codes** (first 3 digits of uppercase-hex serial):
  - `888` = Plaud Note (9-byte serial = 18 hex chars, `0x0059` company ID)
  - `881` = Note Pro
  - `880` = NotePin
  - `882` = NotePin S
  - `860` = Plaud One
- **Protocol versions (`proto_ver`):**
  - `< 20` (e.g., `10` on Plaud Note `V0095`): Plaintext BLE & Wi-Fi Fast Transfer, `ogg_audio=false` (bare 80-byte CELT Opus frames wrapped into Ogg Opus by the host/dock). **Supported end-to-end by both `plaud-probe` and `firmware/`.**
  - `20` (newer Plaud Note firmware / Note Pro `881`): RSA-2048 pre-handshake + ChaCha20-Poly1305 session encryption + `PLAUD.AI` encrypted recordings. **Implemented in `tools/plaud-protocol/` and `tools/plaud-probe/`; not yet wired into `firmware/`.**
  - `30` (Plaud One): ECDH P-256 (`0xFE30`) + AES-GCM / ChaCha20-Poly1305. Not yet implemented.

> **Firmware version tip:** Avoiding the official Plaud phone app prevents automatic firmware updates from upgrading a Protocol `10` device (`V0095`) to Protocol `20`.

---

## 2. Offline Key Material

- **Protocol `10`:** Only requires `bindToken`—your Plaud `user_id` right-padded with ASCII `'0'` to 32 bytes (visible in the Plaud app under *Settings → About → tap logo 10 times*, or via `plaud-probe provision`).
- **Protocol `20`:** Needs three static credentials tied to the owner's Plaud account/device. Because the SN signature has no nonce, once provisioned via `plaud-probe provision`, all transfers run 100% offline:
  1. **`bindToken`**: Owner's Plaud `user_id` right-padded with ASCII `'0'` to 32 bytes.
  2. **`sn_signature` (256 bytes)**: Static RSA-2048 signature over the device serial from `POST /device-app/device/sn-sign` (`{"sns": ["<serial>"]}`).
  3. **`user_rsa_private.pem` / `user_rsa_public.pem`**: Owner's RSA-2048 E2EE keypair from `POST /device-app/e2ee/gen_key`.

---

## 3. BLE Wire Protocol (Little-Endian Throughout)

- **Host → Device command:** `[0x01][cmd u16 LE][params]`
- **Device → Host packet:** byte 0 = packet type (`1` = command response, `2` = recording data, `4` = speed test, `5` = device log).

### Protocol-20 Pre-Handshake Unlock (Before Cmd 1)

1. Subscribe to notifications on `0x2BB0`.
2. Send `sn_signature` as raw chunks on `0x2BB1` (no `0x01` prefix):
   `[0xFE10 u16 LE][total u8][index u8][<= 100 bytes]`
3. *(First bind only)* If device replies `0xFE11`, send `user_rsa_public.pem` the same way using opcode `0xFE12`.
4. Device sends a 256-byte RSA-encrypted session secret in `0xFE12` chunks: `[0xFE12 u16 LE][total u8][index u8][slice]`.
5. Reassemble in index order and decrypt with `user_rsa_private.pem` (RSA PKCS#1 v1.5):
   - `[0..32]`: `key` (32 bytes)
   - `[32..44]`: `nonce` (12 bytes, fixed for session)
   - `[44..56]`: `aad` (12 bytes)
   - `[56..]`: verification ciphertext — must decrypt under `ChaCha20-Poly1305(key, nonce, aad)` to ASCII `"PLAUD.AI"`.
6. Every subsequent BLE packet in both directions is encrypted as:
   `ChaCha20-Poly1305(key, fixed_nonce, aad)` over `[seq u32 LE || plaintext]` (`ciphertext || 16-byte tag`).
   - Host `tx_seq` starts at `1` and pre-increments (first encrypted packet uses `seq = 2`).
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
| `30` | `DeleteFile` | `[session_id u32]` | Reply cmd `31` (**never called by this dock** — sync is strictly non-destructive) |

---

## 4. Wi-Fi Fast Transfer Protocol

The Plaud Note opens a **2.4 GHz** temporary Wi-Fi hotspot (`192.168.84.1`) and transfers recordings at ~130–310 KB/s.

### Sequence

1. *(Protocol ≥ 20)* Save BLE session keys `(key, nonce, aad)` and `wifi_tx_seq = ble_tx_seq`, `wifi_rx_seq = 0`.
2. Ensure BLE is idle (if any BLE sync was active, send `SyncFileStop` cmd `29` and wait ~1.5 s).
3. Send `OpenWifiReq` (cmd `10`, no payload):
   - Status codes: `0` = OK, `1` = Wi-Fi unavailable, `2` = already opened, `3` = busy, `4` = low battery.
   - Extracts `wifiName` (SSID) and `wifiPassword` from response. Fallback if omitted: `SSID = "PLAUD" + last4(serial)`, `password = last8(serial)`.
   - The Plaud drops BLE once its hotspot comes up.
4. **Role reversal:** The **dock/host** joins the Plaud's Wi-Fi AP and **listens as a WebSocket server on TCP port `8081`**. The **Plaud Note connects outbound** as a WebSocket client to `<host-ip>:8081`.
5. Exchange binary WebSocket frames (plaintext on Protocol `10`; AEAD-encrypted with the BLE session keys on Protocol `20`).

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

- **Outgoing (host → device):** Prepend `tx_seq u32 LE` (continuing from BLE `tx_seq`) to the encoded PDU, AEAD-encrypt with `(key, fixed_nonce, aad)` using ChaCha20-Poly1305, and send raw `ciphertext || tag` as a binary WebSocket message.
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

## 5. Recording Decryption & Ogg Opus Framing

### Protocol `10` (Plaintext Bare Opus Frames)

When `ogg_audio == false` on Protocol `10`, the transferred stream consists of raw **80-byte 20 ms mono CELT wideband Opus frames** (TOC byte `0xB8` or `0xB9`) with no container header. Wrap them into an RFC 7845 **Ogg Opus** container:
- `OpusHead`: version `1`, channels `1`, pre-skip `312`, input sample rate `16000`, output gain `0`, mapping family `0`.
- `OpusTags`: vendor string + 0 user comments.
- Audio pages: 1 Opus frame per packet, 50 frames (1 s) per Ogg page, granule increment `+960` per frame (48 kHz), standard Ogg CRC-32 (`0x04C11DB7`, non-reflected, init `0`).

### Protocol `20` (`PLAUD.AI` Encrypted Container)

Protocol-20 devices return a `PLAUD.AI` file with a little-endian 512-byte header:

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

1. RSA PKCS#1 v1.5 decrypt `data[256..512]` with `user_rsa_private.pem`; take the last 32 bytes as `content_key`.
2. Decrypt `body = data[header_size..]` with plain **ChaCha20 (RFC 8439, no Poly1305)**:
   - `segment_size == 0` (Note Pro): decrypt entire body as one stream starting at `counter` → result is already an Ogg Opus file (`OggS`).
   - `segment_size > 0` (original Plaud Note: `80`): decrypt each 80-byte chunk independently with block counter reset to `0` and the same `nonce`, then wrap the resulting 80-byte Opus frames into Ogg Opus as above.
