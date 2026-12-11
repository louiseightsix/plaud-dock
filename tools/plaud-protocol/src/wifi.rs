//! Plaud Wi-Fi Fast Transfer WebSocket PDU framing and message types.
//!
//! During Wi-Fi Fast Transfer:
//! - The dock/host joins the Plaud hotspot and runs a **WebSocket server on port 8081**.
//! - The Plaud Note connects outbound as a WebSocket client.
//! - Binary frames use an 8-byte LE header:
//!   `[pdu_size u24 LE][pdu_version u8 = 1][msg_type u16 LE][json_size u16 LE][json UTF-8][binary?]`
//! - On protocol >= 20, the entire binary frame is AEAD-encrypted with the BLE session keys.

use serde::{Deserialize, Serialize};

use crate::{ble::RecordingSession, session::SessionCipher, ProtocolError, Result};

pub mod msg_type {
    pub const UNIVERSAL_ERROR: u16 = 0;
    pub const HANDSHAKE: u16 = 1;
    pub const SAY_HELLO: u16 = 2;
    pub const HEARTBEAT: u16 = 3;
    pub const WIFI_CLOSE: u16 = 4;
    pub const GET_FILE_LIST: u16 = 11;
    pub const FILE_SYNC: u16 = 12;
    pub const FILE_SYNC_CONTENT: u16 = 13;
    pub const FILE_DELETE: u16 = 14;
    pub const FILE_SYNC_STOP: u16 = 15;
}

/// Decoded unencrypted Wi-Fi WebSocket PDU.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WifiPdu {
    pub pdu_size: u32,
    pub pdu_version: u8,
    pub msg_type: u16,
    pub json: serde_json::Value,
    pub binary: Vec<u8>,
}

/// Encode an outgoing Wi-Fi WebSocket request PDU (unencrypted).
pub fn encode_pdu(msg_type: u16, json: &serde_json::Value) -> Result<Vec<u8>> {
    let json_bytes = serde_json::to_vec(json)?;
    if json_bytes.len() > u16::MAX as usize {
        return Err(ProtocolError::InvalidFrame("Wi-Fi JSON payload > 64KB".into()));
    }
    let total_len = 8 + json_bytes.len();
    if total_len > 0x00FF_FFFF {
        return Err(ProtocolError::InvalidFrame("Wi-Fi PDU > 16MB".into()));
    }

    let mut out = Vec::with_capacity(total_len);
    out.push((total_len & 0xFF) as u8);
    out.push(((total_len >> 8) & 0xFF) as u8);
    out.push(((total_len >> 16) & 0xFF) as u8);
    out.push(1); // pdu_version
    out.extend_from_slice(&msg_type.to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u16).to_le_bytes());
    out.extend_from_slice(&json_bytes);
    Ok(out)
}

/// Encode and optionally encrypt an outgoing Wi-Fi WebSocket message.
pub fn encode_ws_message(
    msg_type: u16,
    json: &serde_json::Value,
    cipher: Option<&mut SessionCipher>,
) -> Result<Vec<u8>> {
    let plain = encode_pdu(msg_type, json)?;
    match cipher {
        Some(c) => c.seal_wifi(&plain),
        None => Ok(plain),
    }
}

/// Decode an incoming Wi-Fi WebSocket binary frame, decrypting first if encrypted.
///
/// Mirrors `WifiAgentImpl.handleIncomingMessage`: inspects `u16 LE` at bytes `4..6`;
/// if `> 200` and a `SessionCipher` is present, AEAD-decrypts before parsing the 8-byte header.
pub fn decode_ws_message(
    raw: &[u8],
    cipher: Option<&mut SessionCipher>,
) -> Result<WifiPdu> {
    if raw.len() < 8 {
        return Err(ProtocolError::PacketTooShort {
            expected: 8,
            actual: raw.len(),
        });
    }
    let peek_type = u16::from_le_bytes([raw[4], raw[5]]);
    let plain_owned;
    let buf: &[u8] = if peek_type > 200 {
        if let Some(c) = cipher {
            plain_owned = c.open(raw)?;
            &plain_owned
        } else {
            return Err(ProtocolError::Crypto(format!(
                "received encrypted Wi-Fi frame (peek_type={peek_type}) with no session cipher"
            )));
        }
    } else {
        raw
    };

    decode_pdu(buf)
}

/// Decode an unencrypted Wi-Fi WebSocket PDU.
pub fn decode_pdu(buf: &[u8]) -> Result<WifiPdu> {
    if buf.len() < 8 {
        return Err(ProtocolError::PacketTooShort {
            expected: 8,
            actual: buf.len(),
        });
    }
    let pdu_size = (buf[0] as u32) | ((buf[1] as u32) << 8) | ((buf[2] as u32) << 16);
    let pdu_version = buf[3];
    let msg_type = u16::from_le_bytes([buf[4], buf[5]]);
    let json_size = u16::from_le_bytes([buf[6], buf[7]]) as usize;

    let json_end = 8 + json_size;
    if buf.len() < json_end {
        return Err(ProtocolError::PacketTooShort {
            expected: json_end,
            actual: buf.len(),
        });
    }
    let json: serde_json::Value = if json_size > 0 {
        serde_json::from_slice(&buf[8..json_end])?
    } else {
        serde_json::Value::Object(Default::default())
    };
    let binary = buf[json_end..].to_vec();

    Ok(WifiPdu {
        pdu_size,
        pdu_version,
        msg_type,
        json,
        binary,
    })
}

// --- Typed Request Builders ---

pub fn handshake_request(bind_token: &str, now_unix_secs: u64) -> serde_json::Value {
    let padded = String::from_utf8(crate::ble::pad_bind_token(bind_token, 32)).unwrap_or_default();
    serde_json::json!({
        "token": padded,
        "stamp": now_unix_secs,
    })
}

pub fn heartbeat_pong_request(now_unix_secs: u64) -> serde_json::Value {
    serde_json::json!({ "stamp": now_unix_secs })
}

pub fn get_file_list_request(uid: u64, start: u64, single: bool) -> serde_json::Value {
    serde_json::json!({
        "uid": uid,
        "start": start,
        "single": i32::from(single),
    })
}

pub fn file_sync_request(session_id: u32, scene: u8, start: u32, end: u32) -> serde_json::Value {
    serde_json::json!({
        "session": session_id,
        "scene": scene,
        "start": start,
        "end": end,
    })
}

pub fn file_sync_stop_request(session_id: u32) -> serde_json::Value {
    serde_json::json!({ "session": session_id })
}

// --- Typed Response Parsers ---

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SayHello {
    #[serde(default)]
    pub sn: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub token: String,
    #[serde(default, rename = "pVer")]
    pub p_ver: i32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WifiHandshakeRsp {
    #[serde(default = "default_neg_one")]
    pub status: i32,
    #[serde(default)]
    pub session: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct HeartbeatPing {
    #[serde(default = "default_neg_one")]
    pub battery: i32,
    #[serde(default)]
    pub charging: i32,
    #[serde(default = "default_neg_one")]
    pub voltage: i32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FileSyncStatusRsp {
    #[serde(default = "default_neg_one")]
    pub status: i32,
    #[serde(default)]
    pub session: u32,
    #[serde(default)]
    pub total: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FileSyncContentMeta {
    #[serde(default)]
    pub session: u32,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub length: usize,
    #[serde(default)]
    pub last: i32,
}

impl FileSyncContentMeta {
    pub fn is_last(&self) -> bool {
        self.last == 1
    }
}

fn default_neg_one() -> i32 {
    -1
}

/// Parse trailing 10-byte binary entries from a Wi-Fi `FileListResponse` (type `11`).
/// Each entry: `[session_id u32 LE][size u32 LE][attrs u16 LE]`.
pub fn parse_wifi_file_list_binary(binary: &[u8]) -> Vec<RecordingSession> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 10 <= binary.len() {
        let session_id = u32::from_le_bytes([binary[i], binary[i + 1], binary[i + 2], binary[i + 3]]);
        let size = u32::from_le_bytes([binary[i + 4], binary[i + 5], binary[i + 6], binary[i + 7]]);
        let attrs = u16::from_le_bytes([binary[i + 8], binary[i + 9]]);
        // Entries with session_id < 100 are device log files, not recordings.
        if session_id >= 100 {
            out.push(RecordingSession {
                session_id,
                size,
                timezone: (attrs & 0xFF) as u8,
                scene: ((attrs >> 8) & 0xFF) as u8,
            });
        }
        i += 10;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{SessionCipherKind, SessionKeys};

    #[test]
    fn pdu_encode_decode_plain_and_encrypted() {
        let keys = SessionKeys {
            key: [0x7Au8; 32],
            nonce: [0x12u8; 12],
            aad: [0x34u8; 12],
            cipher: SessionCipherKind::ChaCha20Poly1305,
        };
        let mut tx = SessionCipher::new_ble(keys.clone()).into_wifi_session();
        let mut rx = SessionCipher::new_ble(keys).into_wifi_session();

        let req = handshake_request("abc", 1_700_000_000);
        let wire = encode_ws_message(msg_type::HANDSHAKE, &req, Some(&mut tx)).unwrap();
        let decoded = decode_ws_message(&wire, Some(&mut rx)).unwrap();
        assert_eq!(decoded.msg_type, msg_type::HANDSHAKE);
        assert_eq!(decoded.pdu_version, 1);
        assert_eq!(decoded.json["stamp"], 1_700_000_000);
        assert_eq!(decoded.json["token"].as_str().unwrap().len(), 32);
    }

    #[test]
    fn parses_wifi_file_list_binary_entries() {
        let mut bin = Vec::new();
        // Device log (< 100) should be skipped
        bin.extend_from_slice(&42u32.to_le_bytes());
        bin.extend_from_slice(&1024u32.to_le_bytes());
        bin.extend_from_slice(&0u16.to_le_bytes());
        // Real recording
        bin.extend_from_slice(&1_750_000_000u32.to_le_bytes());
        bin.extend_from_slice(&65_536u32.to_le_bytes());
        bin.extend_from_slice(&0x0105u16.to_le_bytes());

        let sessions = parse_wifi_file_list_binary(&bin);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, 1_750_000_000);
        assert_eq!(sessions[0].size, 65_536);
    }
}
