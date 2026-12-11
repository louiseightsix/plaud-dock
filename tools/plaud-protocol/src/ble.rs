//! BLE GATT command framing and response parsers for Plaud recorders.
//!
//! All multi-byte integers are little-endian.
//! - App -> Device commands: `[0x01][cmd u16 LE][params]`
//! - Device -> App packets: byte 0 = packet type (`1` = command reply, `2` = recording data)

use crate::{ProtocolError, Result};

pub mod cmd {
    pub const HANDSHAKE: u16 = 1;
    pub const GET_SSN: u16 = 2;
    pub const GET_STATE: u16 = 3;
    pub const TIME_SYNC: u16 = 4;
    pub const GET_STORAGE: u16 = 6;
    pub const SETTING: u16 = 8;
    pub const GET_BATTERY: u16 = 9;
    /// Open Wi-Fi Fast Transfer hotspot (`OpenWifiReq` / `OpenWifiRsp`).
    pub const OPEN_WIFI: u16 = 10;
    pub const DEVICE_EVENT: u16 = 19;
    pub const RECORD_START: u16 = 20;
    pub const RECORD_PAUSE: u16 = 21;
    pub const RECORD_RESUME: u16 = 22;
    pub const RECORD_STOP: u16 = 23;
    pub const GET_REC_SESSIONS: u16 = 26;
    pub const SYNC_FILE_START: u16 = 28;
    /// As reply: file tail; as request: stop active BLE file sync.
    pub const SYNC_FILE_TAIL_OR_STOP: u16 = 29;
    /// As reply to cmd 29: stop ack; as request: delete file (`session_id u32`).
    pub const SYNC_FILE_STOP_RSP_OR_DELETE: u16 = 30;
    pub const DELETE_FILE_RSP: u16 = 31;

    // Pre-handshake raw opcodes (no leading 0x01 byte)
    pub const FE10_SN_SIGNATURE: u16 = 0xFE10;
    pub const FE11_NEED_PUBLIC_KEY: u16 = 0xFE11;
    pub const FE12_KEY_EXCHANGE: u16 = 0xFE12;
    pub const FE30_ECC_START: u16 = 0xFE30;
}

/// Build a standard BLE command frame: `[0x01][cmd u16 LE][params]`.
pub fn build_command(cmd_id: u16, params: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(3 + params.len());
    out.push(0x01);
    out.extend_from_slice(&cmd_id.to_le_bytes());
    out.extend_from_slice(params);
    out
}

/// Pad or truncate a bind token (Plaud `user_id`) to `len` ASCII bytes using `'0'` (`0x30`).
pub fn pad_bind_token(token: &str, len: usize) -> Vec<u8> {
    let mut bytes = token.as_bytes().to_vec();
    if bytes.len() < len {
        bytes.resize(len, b'0');
    } else {
        bytes.truncate(len);
    }
    bytes
}

/// Build a `Handshake` (cmd `1`) packet.
pub fn build_handshake(bind_token: &str, port_version: u16, second: bool) -> Vec<u8> {
    let token_len = if port_version >= 9 { 32 } else { 16 };
    let token = pad_bind_token(bind_token, token_len);
    let mut params = Vec::with_capacity(3 + token_len);
    params.push(0x02);
    params.push(0x00);
    if port_version >= 3 {
        params.push(u8::from(second));
    }
    params.extend_from_slice(&token);
    build_command(cmd::HANDSHAKE, &params)
}

/// Build a `GetRecSessions` (cmd `26`) request: `[now u32][start_session u32][flag u8]`.
pub fn build_session_list(now_unix_secs: u32, start_session: u32, flag: u8) -> Vec<u8> {
    let mut params = Vec::with_capacity(9);
    params.extend_from_slice(&now_unix_secs.to_le_bytes());
    params.extend_from_slice(&start_session.to_le_bytes());
    params.push(flag);
    build_command(cmd::GET_REC_SESSIONS, &params)
}

/// Build a `SyncFileStart` (cmd `28`) request: `[session_id u32][start_offset u32][end_offset u32]`.
pub fn build_sync_file_start(session_id: u32, start_offset: u32, end_offset: u32) -> Vec<u8> {
    let mut params = Vec::with_capacity(12);
    params.extend_from_slice(&session_id.to_le_bytes());
    params.extend_from_slice(&start_offset.to_le_bytes());
    params.extend_from_slice(&end_offset.to_le_bytes());
    build_command(cmd::SYNC_FILE_START, &params)
}

/// Build a `SyncFileStop` (cmd `29`) request.
pub fn build_sync_file_stop() -> Vec<u8> {
    build_command(cmd::SYNC_FILE_TAIL_OR_STOP, &[])
}

/// Build an `OpenWifiReq` (cmd `10`) request (`[0x01][0x0A 0x00]`).
pub fn build_open_wifi() -> Vec<u8> {
    build_command(cmd::OPEN_WIFI, &[])
}

/// Build a `GetBattery` (cmd `9`) request.
pub fn build_get_battery() -> Vec<u8> {
    build_command(cmd::GET_BATTERY, &[])
}

/// Build a `GetStorage` (cmd `6`) request.
pub fn build_get_storage() -> Vec<u8> {
    build_command(cmd::GET_STORAGE, &[])
}

/// Build a `DeviceEvent` ack (cmd `19`): `[event_type u16][seq u16]`.
pub fn build_event_ack(event_type: u16, seq: u16) -> Vec<u8> {
    let mut params = Vec::with_capacity(4);
    params.extend_from_slice(&event_type.to_le_bytes());
    params.extend_from_slice(&seq.to_le_bytes());
    build_command(cmd::DEVICE_EVENT, &params)
}

/// Build raw pre-handshake chunks for `0xFE10` (SN signature) or `0xFE12` (user RSA public key).
/// Wire format: `[opcode u16 LE][total u8][index u8][<= 100 bytes]` (no `0x01` prefix).
pub fn build_fe_chunks(opcode: u16, blob: &[u8]) -> Result<Vec<Vec<u8>>> {
    if blob.is_empty() {
        return Err(ProtocolError::InvalidFrame(
            "pre-handshake blob is empty".into(),
        ));
    }
    let total = blob.len().div_ceil(100);
    if total > u8::MAX as usize {
        return Err(ProtocolError::InvalidFrame(format!(
            "pre-handshake blob too large ({total} chunks)"
        )));
    }
    let mut out = Vec::with_capacity(total);
    for (idx, chunk) in blob.chunks(100).enumerate() {
        let mut pkt = Vec::with_capacity(4 + chunk.len());
        pkt.extend_from_slice(&opcode.to_le_bytes());
        pkt.push(total as u8);
        pkt.push(idx as u8);
        pkt.extend_from_slice(chunk);
        out.push(pkt);
    }
    Ok(out)
}

/// Check if an incoming packet is a command response (`[0x01][cmd u16 LE]...`) and return `cmd`.
pub fn response_cmd(pkt: &[u8]) -> Option<u16> {
    if pkt.len() >= 3 && pkt[0] == 0x01 {
        Some(u16::from_le_bytes([pkt[1], pkt[2]]))
    } else {
        None
    }
}

/// Parsed `HandShakeRsp` (cmd `1`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandshakeResponse {
    pub status: u8,
    pub port_version: u16,
    pub tz_hours: i8,
    pub tz_minutes: i8,
    pub channels: u8,
    pub wifi_supported: bool,
    pub no_ns_agc: bool,
    pub ogg_audio: bool,
}

pub fn parse_handshake_response(pkt: &[u8]) -> Result<HandshakeResponse> {
    if response_cmd(pkt) != Some(cmd::HANDSHAKE) {
        return Err(ProtocolError::InvalidFrame(
            "not a HandShakeRsp packet".into(),
        ));
    }
    if pkt.len() < 6 {
        return Err(ProtocolError::PacketTooShort {
            expected: 6,
            actual: pkt.len(),
        });
    }
    let status = pkt[3];
    if status != 0 {
        let meaning = match status {
            1 => "token mismatch (bound to another account)",
            2 => "recording in progress",
            3 => "rejected on device",
            4 => "SSN check failed",
            255 => "not in pairing mode",
            _ => "unknown handshake error",
        };
        return Err(ProtocolError::DeviceStatus {
            status: status as i32,
            context: meaning.into(),
        });
    }
    Ok(HandshakeResponse {
        status,
        port_version: u16::from_le_bytes([pkt[4], pkt[5]]),
        tz_hours: pkt.get(6).copied().unwrap_or(0) as i8,
        tz_minutes: pkt.get(7).copied().unwrap_or(0) as i8,
        channels: pkt.get(8).copied().unwrap_or(1),
        wifi_supported: pkt.get(9).copied().unwrap_or(0) != 0,
        no_ns_agc: pkt.get(10).copied().unwrap_or(0) != 0,
        ogg_audio: pkt.get(11).copied().unwrap_or(0) == 1,
    })
}

/// Parsed `OpenWifiRsp` (cmd `10`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenWifiResponse {
    pub status: u8,
    pub ssid: Option<String>,
    pub password: Option<String>,
}

impl OpenWifiResponse {
    pub fn status_message(&self) -> &'static str {
        match self.status {
            0 => "OK",
            1 => "Wi-Fi module not available",
            2 => "Wi-Fi already opened",
            3 => "Device busy",
            4 => "Low battery",
            _ => "Unknown error",
        }
    }
}

pub fn parse_open_wifi_response(pkt: &[u8]) -> Result<OpenWifiResponse> {
    if response_cmd(pkt) != Some(cmd::OPEN_WIFI) {
        return Err(ProtocolError::InvalidFrame(
            "not an OpenWifiRsp packet".into(),
        ));
    }
    if pkt.len() < 4 {
        return Err(ProtocolError::PacketTooShort {
            expected: 4,
            actual: pkt.len(),
        });
    }
    let status = pkt[3];
    if status != 0 {
        return Ok(OpenWifiResponse {
            status,
            ssid: None,
            password: None,
        });
    }
    let mut ssid = None;
    let mut password = None;
    if pkt.len() > 4 {
        let ssid_len = pkt[4] as usize;
        let ssid_start = 5;
        let ssid_end = ssid_start + ssid_len;
        if ssid_len > 0 && ssid_end <= pkt.len() {
            ssid = Some(String::from_utf8_lossy(&pkt[ssid_start..ssid_end]).into_owned());
        }
        if ssid_end < pkt.len() {
            let pass_len = pkt[ssid_end] as usize;
            let pass_start = ssid_end + 1;
            let pass_end = pass_start + pass_len;
            if pass_len > 0 && pass_end <= pkt.len() {
                password = Some(String::from_utf8_lossy(&pkt[pass_start..pass_end]).into_owned());
            }
        }
    }
    Ok(OpenWifiResponse {
        status,
        ssid,
        password,
    })
}

/// One recording entry returned by `GetRecSessions` (BLE cmd `26`) or Wi-Fi `FileListResponse`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordingSession {
    /// Recording start timestamp in Unix seconds.
    pub session_id: u32,
    /// Raw file size on device in bytes.
    pub size: u32,
    pub timezone: u8,
    pub scene: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionListPage {
    pub request_ts: u32,
    pub total: u16,
    pub offset: u16,
    pub entries: Vec<RecordingSession>,
}

pub fn parse_session_list_page(pkt: &[u8], port_version: u16) -> Result<SessionListPage> {
    if response_cmd(pkt) != Some(cmd::GET_REC_SESSIONS) {
        return Err(ProtocolError::InvalidFrame(
            "not a GetRecSessions response".into(),
        ));
    }
    if pkt.len() < 11 {
        return Err(ProtocolError::PacketTooShort {
            expected: 11,
            actual: pkt.len(),
        });
    }
    let request_ts = u32::from_le_bytes([pkt[3], pkt[4], pkt[5], pkt[6]]);
    let total = u16::from_le_bytes([pkt[7], pkt[8]]);
    let offset = u16::from_le_bytes([pkt[9], pkt[10]]);
    let stride = match port_version {
        1 => 8,
        2..=6 => 9,
        _ => 10,
    };

    let mut entries = Vec::new();
    let mut pos = 11;
    while pos + stride <= pkt.len() {
        let session_id = u32::from_le_bytes([pkt[pos], pkt[pos + 1], pkt[pos + 2], pkt[pos + 3]]);
        let size = u32::from_le_bytes([pkt[pos + 4], pkt[pos + 5], pkt[pos + 6], pkt[pos + 7]]);
        let (timezone, scene) = match stride {
            8 => (0, 0),
            9 => (0, pkt[pos + 8]),
            _ => (pkt[pos + 8], pkt[pos + 9]),
        };
        entries.push(RecordingSession {
            session_id,
            size,
            timezone,
            scene,
        });
        pos += stride;
    }

    Ok(SessionListPage {
        request_ts,
        total,
        offset,
        entries,
    })
}

/// Parsed BLE file data packet (type `2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BleDataPacket<'a> {
    Chunk {
        session_id: Option<u32>,
        offset: u32,
        data: &'a [u8],
    },
    EndOfFile {
        session_id: Option<u32>,
        code: u8,
    },
}

pub fn parse_ble_data_packet(pkt: &[u8], port_version: u16) -> Result<BleDataPacket<'_>> {
    if pkt.first().copied() != Some(0x02) {
        return Err(ProtocolError::InvalidFrame(
            "not a type-2 BLE data packet".into(),
        ));
    }
    let (session_id, idx) = if port_version >= 7 {
        if pkt.len() < 10 {
            return Err(ProtocolError::PacketTooShort {
                expected: 10,
                actual: pkt.len(),
            });
        }
        (
            Some(u32::from_le_bytes([pkt[1], pkt[2], pkt[3], pkt[4]])),
            5,
        )
    } else {
        if pkt.len() < 6 {
            return Err(ProtocolError::PacketTooShort {
                expected: 6,
                actual: pkt.len(),
            });
        }
        (None, 1)
    };

    let offset = u32::from_le_bytes([pkt[idx], pkt[idx + 1], pkt[idx + 2], pkt[idx + 3]]);
    if offset == 0xFFFF_FFFF {
        let code = pkt.get(idx + 5).copied().unwrap_or(0);
        return Ok(BleDataPacket::EndOfFile { session_id, code });
    }
    let len = pkt[idx + 4] as usize;
    let start = idx + 5;
    let end = (start + len).min(pkt.len());
    Ok(BleDataPacket::Chunk {
        session_id,
        offset,
        data: &pkt[start..end],
    })
}

/// Parse an incoming `DeviceEvent` push (cmd `19`) to check if an ack is needed.
pub fn parse_device_event_ack(pkt: &[u8]) -> Option<(u16, u16)> {
    if response_cmd(pkt) == Some(cmd::DEVICE_EVENT) && pkt.len() >= 8 && pkt[7] == 1 {
        let event_type = u16::from_le_bytes([pkt[3], pkt[4]]);
        let seq = u16::from_le_bytes([pkt[5], pkt[6]]);
        Some((event_type, seq))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_handshake_response() {
        // Real observed Note Pro handshake response from plaude-archiver docs
        let raw = [
            0x01, 0x01, 0x00, 0x00, 0x14, 0x00, 0x05, 0x1e, 0x01, 0x01, 0x00, 0x01, 0x56, 0x00,
            0x07, 0x01,
        ];
        let rsp = parse_handshake_response(&raw).unwrap();
        assert_eq!(rsp.status, 0);
        assert_eq!(rsp.port_version, 20);
        assert_eq!(rsp.tz_hours, 5);
        assert_eq!(rsp.tz_minutes, 30);
        assert_eq!(rsp.channels, 1);
        assert!(rsp.wifi_supported);
        assert!(rsp.ogg_audio);
    }

    #[test]
    fn parses_open_wifi_response_with_ssid_and_password() {
        let ssid = b"PlaudCDEF";
        let pass = b"89ABCDEF";
        let mut pkt = vec![0x01, 0x0A, 0x00, 0x00, ssid.len() as u8];
        pkt.extend_from_slice(ssid);
        pkt.push(pass.len() as u8);
        pkt.extend_from_slice(pass);

        let rsp = parse_open_wifi_response(&pkt).unwrap();
        assert_eq!(rsp.status, 0);
        assert_eq!(rsp.ssid.as_deref(), Some("PlaudCDEF"));
        assert_eq!(rsp.password.as_deref(), Some("89ABCDEF"));
    }

    #[test]
    fn builds_handshake_matching_apk() {
        let pkt = build_handshake("user123", 20, true);
        assert_eq!(&pkt[..6], &[0x01, 0x01, 0x00, 0x02, 0x00, 0x01]);
        assert_eq!(pkt.len(), 6 + 32);
        assert_eq!(&pkt[6..13], b"user123");
        assert!(pkt[13..].iter().all(|&b| b == b'0'));
    }

    #[test]
    fn parses_session_list_entries() {
        let mut pkt = vec![0x01, 26, 0x00];
        pkt.extend_from_slice(&1_700_000_000u32.to_le_bytes()); // req_ts
        pkt.extend_from_slice(&1u16.to_le_bytes()); // total
        pkt.extend_from_slice(&0u16.to_le_bytes()); // offset
        pkt.extend_from_slice(&1_700_000_123u32.to_le_bytes()); // session_id
        pkt.extend_from_slice(&34_816u32.to_le_bytes()); // size
        pkt.push(0x00); // tz
        pkt.push(0x01); // scene

        let page = parse_session_list_page(&pkt, 20).unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].session_id, 1_700_000_123);
        assert_eq!(page.entries[0].size, 34_816);
        assert_eq!(page.entries[0].scene, 1);
    }
}
