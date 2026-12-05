//! BLE advertisement manufacturer-data parser for Plaud recorders.
//!
//! Manufacturer data layout (`0x005D`, with or without the leading 2-byte company ID):
//! `[company u16 LE][n][project, n bytes][L][version, L bytes][S][serial, S bytes][proto_ver u16 LE?]`
//!
//! Original Plaud Note (`888`) uses a 9-byte serial (`S = 9`, 18 hex chars), while
//! Plaud Note Pro (`881`) uses an 8-byte serial (`S = 8`, 16 hex chars).

use std::fmt;

/// Known Plaud hardware models (first 3 digits of uppercase-hex serial).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaudModel {
    /// Original Plaud Note (`888`)
    Note,
    /// Plaud Note Pro (`881` / `883`)
    NotePro,
    /// Plaud NotePin (`880`)
    NotePin,
    /// Plaud NotePin S (`882`)
    NotePinS,
    /// Plaud One (`860`)
    One,
    /// Unrecognized model prefix
    Unknown(u16),
}

impl PlaudModel {
    pub fn from_project_code(code: u16) -> Self {
        match code {
            888 => Self::Note,
            881 | 883 => Self::NotePro,
            880 => Self::NotePin,
            882 => Self::NotePinS,
            860 => Self::One,
            other => Self::Unknown(other),
        }
    }

    pub fn from_serial(serial: &str) -> Self {
        let prefix = serial.get(0..3).and_then(|s| s.parse::<u16>().ok());
        match prefix {
            Some(code) => Self::from_project_code(code),
            None => Self::Unknown(0),
        }
    }
}

impl fmt::Display for PlaudModel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Note => write!(f, "Plaud Note (888)"),
            Self::NotePro => write!(f, "Plaud Note Pro (881)"),
            Self::NotePin => write!(f, "Plaud NotePin (880)"),
            Self::NotePinS => write!(f, "Plaud NotePin S (882)"),
            Self::One => write!(f, "Plaud One (860)"),
            Self::Unknown(c) => write!(f, "Unknown ({c})"),
        }
    }
}

/// Parsed fields from a Plaud BLE advertisement manufacturer-data payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaudAdvertisement {
    pub company_id: u16,
    pub project_code: Option<u16>,
    pub model: PlaudModel,
    pub serial: String,
    pub protocol_version: Option<u16>,
}

impl PlaudAdvertisement {
    /// Whether this device requires an encrypted session handshake (protocol >= 20).
    pub fn is_encrypted(&self) -> bool {
        self.protocol_version.is_some_and(|v| v >= 20)
    }

    /// Fallback Wi-Fi Fast Transfer SSID if `OpenWifiRsp` omits one: `"Plaud" + last4(serial)`.
    pub fn fallback_wifi_ssid(&self) -> String {
        fallback_wifi_ssid(&self.serial)
    }

    /// Fallback Wi-Fi Fast Transfer password if `OpenWifiRsp` omits one: `last8(serial)`.
    pub fn fallback_wifi_password(&self) -> String {
        fallback_wifi_password(&self.serial)
    }
}

pub fn fallback_wifi_ssid(serial: &str) -> String {
    let tail: String = serial
        .chars()
        .rev()
        .take(4)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    format!("Plaud{tail}")
}

pub fn fallback_wifi_password(serial: &str) -> String {
    serial
        .chars()
        .rev()
        .take(8)
        .collect::<String>()
        .chars()
        .rev()
        .collect()
}

/// Parse manufacturer data given `(company_id, payload_without_company_id)`,
/// matching the format returned by `btleplug`'s `manufacturer_data` map.
pub fn parse_manufacturer_data(company_id: u16, payload: &[u8]) -> Option<PlaudAdvertisement> {
    let mut framed = Vec::with_capacity(payload.len() + 2);
    framed.extend_from_slice(&company_id.to_le_bytes());
    framed.extend_from_slice(payload);
    parse_framed_manufacturer_data(&framed)
}

/// Parse raw manufacturer data that already starts with the 2-byte LE company ID
/// (e.g., CoreBluetooth's `CBAdvertisementDataManufacturerDataKey`).
pub fn parse_framed_manufacturer_data(b: &[u8]) -> Option<PlaudAdvertisement> {
    const KNOWN_PREFIXES: [&str; 6] = ["888", "881", "883", "880", "882", "860"];

    if b.len() < 5 {
        return None;
    }
    let company_id = u16::from_le_bytes([b[0], b[1]]);

    // Structured TLV-like layout:
    // [company u16][n][project, n bytes][L][version, L bytes][S][serial, S bytes][...proto_ver?]
    let n = b[2] as usize;
    let project_code = if n == 2 && b.len() >= 5 {
        Some(u16::from_le_bytes([b[3], b[4]]))
    } else {
        None
    };

    let v_at = 3 + n;
    if v_at < b.len() {
        let l = b[v_at] as usize;
        let s_at = v_at + 1 + l;
        if s_at < b.len() {
            let sl = b[s_at] as usize;
            let s_end = s_at + 1 + sl;
            if (8..=10).contains(&sl) && s_end <= b.len() {
                let serial = bytes_to_upper_hex(&b[s_at + 1..s_end]);
                if KNOWN_PREFIXES.iter().any(|p| serial.starts_with(p)) {
                    // Protocol version lives at bytes 20..22 (offset 18..20 after the 2-byte
                    // company ID) on both 8-byte serial Note Pro (1-byte pad at byte 19) and
                    // 9-byte serial original Plaud Note (serial ends right at byte 20).
                    let proto_off = s_end.max(20);
                    let protocol_version = if proto_off + 2 <= b.len() {
                        Some(u16::from_le_bytes([b[proto_off], b[proto_off + 1]]))
                    } else {
                        None
                    };
                    let model = project_code
                        .map(PlaudModel::from_project_code)
                        .unwrap_or_else(|| PlaudModel::from_serial(&serial));
                    return Some(PlaudAdvertisement {
                        company_id,
                        project_code,
                        model,
                        serial,
                        protocol_version,
                    });
                }
            }
        }
    }

    // Fallback: byte-aligned scan for an 8-byte or 9-byte serial starting with a known model prefix.
    let hex = bytes_to_upper_hex(b);
    for serial_hex_len in [18usize, 16usize] {
        let mut i = 0;
        while i + serial_hex_len <= hex.len() {
            let window = &hex[i..i + serial_hex_len];
            if KNOWN_PREFIXES.iter().any(|p| window.starts_with(p)) {
                let serial = window.to_string();
                let model = project_code
                    .map(PlaudModel::from_project_code)
                    .unwrap_or_else(|| PlaudModel::from_serial(&serial));
                return Some(PlaudAdvertisement {
                    company_id,
                    project_code,
                    model,
                    serial,
                    protocol_version: None,
                });
            }
            i += 2;
        }
    }

    None
}

fn bytes_to_upper_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{byte:02X}");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_original_plaud_note_9_byte_serial() {
        // Real Plaud Note (888) layout on company ID 0x0059:
        // [company=0x0059][n=2][project=888 (0x0378)][L=4][ver=4B][S=9][serial 9B][proto=10 u16 LE][04][4B][01][01]
        let mut raw = Vec::new();
        raw.extend_from_slice(&0x0059u16.to_le_bytes());
        raw.push(2);
        raw.extend_from_slice(&888u16.to_le_bytes());
        raw.push(4);
        raw.extend_from_slice(&[0x56, 0x5F, 0x00, 0x00]);
        raw.push(9);
        raw.extend_from_slice(&[0x88, 0x81, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF]);
        raw.extend_from_slice(&10u16.to_le_bytes());
        raw.extend_from_slice(&[0x04, 0xAA, 0xBB, 0xCC, 0xDD, 0x01, 0x01]);

        let adv = parse_framed_manufacturer_data(&raw).expect("should parse 888 advert");
        assert_eq!(adv.company_id, 0x0059);
        assert_eq!(adv.project_code, Some(888));
        assert_eq!(adv.model, PlaudModel::Note);
        assert_eq!(adv.serial, "888123456789ABCDEF");
        assert_eq!(adv.protocol_version, Some(10));
        assert!(!adv.is_encrypted());
        assert_eq!(adv.fallback_wifi_ssid(), "PlaudCDEF");
        assert_eq!(adv.fallback_wifi_password(), "89ABCDEF");
    }

    #[test]
    fn parses_note_pro_8_byte_serial() {
        let mut payload = Vec::new();
        payload.push(2);
        payload.extend_from_slice(&881u16.to_le_bytes());
        payload.push(4);
        payload.extend_from_slice(&[0x01, 0x00, 0x00, 0x00]);
        payload.push(8);
        payload.extend_from_slice(&[0x88, 0x10, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
        payload.push(0x01);
        payload.extend_from_slice(&20u16.to_le_bytes());

        let adv = parse_manufacturer_data(0x005D, &payload).expect("should parse 881 advert");
        assert_eq!(adv.model, PlaudModel::NotePro);
        assert_eq!(adv.serial, "8810112233445566");
        assert_eq!(adv.protocol_version, Some(20));
    }
}
