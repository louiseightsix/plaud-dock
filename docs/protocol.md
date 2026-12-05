# Plaud Note Protocol Notes

> Status: **To be verified against hardware in Phase 1 (`tools/plaud-probe/`).**

## Known Public References

- [`plaude-archiver`](https://github.com/roopen219/plaude-archiver) — Reverse-engineered Plaud BLE protocol, encrypted handshake, and `.ogg` (Opus) extraction.
- [`OpenPlod`](https://github.com/RemiPelloux/OpenPlod) — Local-first vault with Rust BLE bridge implementing GATT framing and encrypted session handling.

## Verification Checklist (Phase 1)

- [ ] Confirm BLE service/characteristic UUIDs on Plaud Note (non-Pro)
- [ ] Confirm handshake cipher & bind token format on current firmware
- [ ] Confirm audio format & typical file sizes (`.ogg` / Opus bitrate)
- [ ] Confirm Wi-Fi Fast Transfer trigger command over BLE
- [ ] Confirm Wi-Fi Fast Transfer AP band (**2.4 GHz vs 5 GHz**), SSID/password exchange, and HTTP/TCP/WebSocket file transfer protocol
- [ ] Confirm whether synced recordings can be queried by ID/timestamp without deleting them from the Plaud Note
