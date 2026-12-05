//! Platform-agnostic implementation of the Plaud Note BLE and Wi-Fi Fast Transfer protocols.
//!
//! Designed to be tested on desktop (`tools/plaud-probe/`) and reused directly in
//! ESP32 firmware (`firmware/` with `esp-idf-svc`).

pub mod advert;
pub mod audio;
pub mod ble;
pub mod session;
pub mod wifi;

use thiserror::Error;

/// Primary Plaud GATT service UUID (`0x1910`).
pub const PLAUD_SERVICE_UUID: u128 = 0x00001910_0000_1000_8000_00805f9b34fb;
/// Short advertised service UUID (`0x504C`, ASCII `"PL"`).
pub const PLAUD_ADVERT_UUID: u128 = 0x0000504c_0000_1000_8000_00805f9b34fb;
/// Device -> App notify characteristic UUID (`0x2BB0`).
pub const PLAUD_NOTIFY_UUID: u128 = 0x00002bb0_0000_1000_8000_00805f9b34fb;
/// App -> Device write characteristic UUID (`0x2BB1`).
pub const PLAUD_WRITE_UUID: u128 = 0x00002bb1_0000_1000_8000_00805f9b34fb;
/// Standard BLE Battery Service (`0x180F`) and Battery Level characteristic (`0x2A19`).
pub const BATTERY_SERVICE_UUID: u128 = 0x0000180f_0000_1000_8000_00805f9b34fb;
pub const BATTERY_LEVEL_UUID: u128 = 0x00002a19_0000_1000_8000_00805f9b34fb;
/// Plaud BLE manufacturer company ID (`0x005D`).
pub const PLAUD_MANUFACTURER_ID: u16 = 0x005D;
/// Default TCP port that the host/dock WebSocket server listens on during Wi-Fi Fast Transfer.
pub const PLAUD_WIFI_WS_PORT: u16 = 8081;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("packet too short: expected at least {expected} bytes, got {actual}")]
    PacketTooShort { expected: usize, actual: usize },

    #[error("invalid packet or framing: {0}")]
    InvalidFrame(String),

    #[error("unsupported protocol or version: {0}")]
    Unsupported(String),

    #[error("device returned error status {status}: {context}")]
    DeviceStatus { status: i32, context: String },

    #[error("cryptographic error: {0}")]
    Crypto(String),

    #[error("replayed or out-of-order sequence number {received} (last={last})")]
    ReplaySequence { received: u32, last: i64 },

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("audio validation error: {0}")]
    Audio(String),
}

pub type Result<T> = std::result::Result<T, ProtocolError>;
