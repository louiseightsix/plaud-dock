# Plaud Note Protocol Notes

> Status: **Preliminary research — to be verified against hardware in Phase 1 (`tools/plaud-probe/`).**

## Why Wireless (BLE + Wi-Fi) Instead of USB?

Although the Plaud Note's proprietary 4-pin magnetic cable carries data pins and early firmware reportedly exposed USB mass storage ("U-disk") mode, newer Plaud firmware (v2.1+) disables raw USB file extraction over the magnetic port. In this dock, the OEM magnetic head is used strictly for **power (5V + GND)**, and all recording retrieval happens wirelessly.

## Known Public References

- [`plaude-archiver`](https://github.com/roopen219/plaude-archiver) — Reverse-engineered Plaud BLE protocol, encrypted handshake, and `.ogg` (Opus) extraction.
- [`OpenPlod`](https://github.com/RemiPelloux/OpenPlod) — Local-first vault with a Rust BLE bridge implementing GATT framing and encrypted session handling.

## Baseline Findings (From Public References)

- **Transport:** BLE GATT for control, listing, and standard syncing; temporary Wi-Fi hotspot ("Fast Transfer") for bulk audio download.
- **Encryption & Identity:**
  - Encrypted BLE session handshake using **ECDH (P-256)** / **RSA** key exchange with **ChaCha20-Poly1305** or **AES-GCM** packet encryption (exact scheme depends on model/firmware).
  - Device binding relies on identity keys / bind token tied to the device serial number (9 bytes on original models).
- **Wi-Fi Fast Transfer:** Triggered over the authenticated BLE channel (SDK traces reference commands such as `openWiFi` / `getWifiSyncStart`), causing the Plaud to spin up a temporary local Wi-Fi AP.
- **Audio Format:** Recordings decrypt to standard **Ogg Opus** (`.ogg`), roughly ~7–14 MB per hour.

## Verification Checklist (Phase 1)

- [ ] Confirm BLE service/characteristic UUIDs on Plaud Note (non-Pro)
- [ ] Confirm handshake cipher & bind token format on current firmware
- [ ] Confirm audio format & typical file sizes (`.ogg` / Opus bitrate)
- [ ] Confirm Wi-Fi Fast Transfer trigger command over BLE
- [ ] Confirm Wi-Fi Fast Transfer AP band (**2.4 GHz vs 5 GHz**), SSID/password exchange, and HTTP/TCP/WebSocket file transfer protocol
- [ ] Confirm whether synced recordings can be queried by ID/timestamp without deleting them from the Plaud Note
