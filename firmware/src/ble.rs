//! BLE scanner and GATT client for Plaud Note using `esp32-nimble` + `plaud-protocol`.
//!
//! Runs the BLE phase sequentially before Wi-Fi:
//! 1. Scans for the Plaud Note (`0x504C` / `0x1910` / name `"PLAUD"` / manufacturer data).
//! 2. Connects, subscribes to `0x2BB0`, writes commands to `0x2BB1`.
//! 3. Runs `Handshake` (cmd `1`) + `GetRecSessions` (cmd `26`).
//! 4. Sends `OpenWifiReq` (cmd `10`) to bring up the Plaud Note's 2.4 GHz hotspot.
//! 5. Disconnects and calls `BLEDevice::deinit_full()` to reclaim RAM and hand the 2.4 GHz radio to Wi-Fi.

use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use bstr::ByteSlice;
use esp32_nimble::{
    utilities::BleUuid, BLEAddress, BLEDevice, BLERemoteCharacteristic, BLEScan,
};
use esp_idf_svc::hal::delay::FreeRtos;
use esp_idf_svc::hal::task::block_on;
use log::{info, warn};
use plaud_protocol::{
    advert::{fallback_wifi_password, fallback_wifi_ssid, parse_manufacturer_data, PlaudAdvertisement},
    ble::{self, cmd, HandshakeResponse, RecordingSession},
};

use crate::storage::SdStorage;

const SERVICE_UUID: BleUuid = BleUuid::from_uuid16(0x1910);
const ADVERT_UUID: BleUuid = BleUuid::from_uuid16(0x504C);
const NOTIFY_UUID: BleUuid = BleUuid::from_uuid16(0x2BB0);
const WRITE_UUID: BleUuid = BleUuid::from_uuid16(0x2BB1);

/// Reasonable fallback Unix timestamp (2025-12) used when the ESP32 RTC has not yet synced via NTP.
const FALLBACK_UNIX_SECS: u32 = 1_765_000_000;

fn now_unix_secs_u32() -> u32 {
    let sys = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as u32;
    sys.max(FALLBACK_UNIX_SECS)
}

#[derive(Debug, Clone)]
pub struct DiscoveredPlaud {
    pub addr: BLEAddress,
    pub name: String,
    pub rssi: i32,
    pub advert: Option<PlaudAdvertisement>,
}

/// Output of the BLE phase.
#[derive(Debug, Clone)]
pub enum BlePhaseOutcome {
    /// No Plaud Note was advertising nearby (cycle may still upload buffered SD recordings).
    NotFound,
    /// `PLAUD_BIND_TOKEN` is empty (scan-only mode).
    DiscoveryOnly,
    /// All BLE-reported recordings are already tracked in the microSD ledger; skipped `OpenWifiReq`.
    AllSynced {
        serial: Option<String>,
        ble_sessions: usize,
    },
    /// `OpenWifiReq` succeeded; proceed to Plaud Wi-Fi Fast Transfer.
    WifiTriggered(WifiTriggerResult),
}

/// Output of the BLE phase needed to launch Wi-Fi Fast Transfer.
#[derive(Debug, Clone)]
pub struct WifiTriggerResult {
    pub serial: Option<String>,
    pub port_version: u16,
    pub handshake: HandshakeResponse,
    pub ble_sessions: Vec<RecordingSession>,
    pub wifi_ssid: String,
    pub wifi_password: String,
}

fn format_hex_preview(bytes: &[u8], max_bytes: usize) -> String {
    let shown = bytes.len().min(max_bytes);
    let mut s = String::with_capacity(shown * 2 + 4);
    for &b in &bytes[..shown] {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    if bytes.len() > max_bytes {
        s.push_str("...");
    }
    s
}

/// Scan nearby BLE devices, connect to the Plaud Note, run Handshake + GetRecSessions, and
/// send `OpenWifiReq` only if there are recordings not yet in the microSD sync ledger.
///
/// Always tears down NimBLE before returning so Wi-Fi gets full RAM and clean 2.4 GHz radio access.
pub fn run_ble_phase(
    bind_token: &str,
    target_serial: Option<&str>,
    storage: Option<&SdStorage>,
) -> Result<BlePhaseOutcome> {
    let result = block_on(run_ble_phase_async(bind_token, target_serial, storage));

    // Always tear down NimBLE before returning so Wi-Fi gets full RAM & clean 2.4 GHz radio access.
    if let Err(e) = BLEDevice::deinit_full() {
        warn!("[BLE] deinit_full warning: {e:?}");
    } else {
        info!("[BLE] NimBLE stack shut down (RAM & 2.4 GHz radio released)");
    }

    result
}

async fn run_ble_phase_async(
    bind_token: &str,
    target_serial: Option<&str>,
    storage: Option<&SdStorage>,
) -> Result<BlePhaseOutcome> {
    BLEDevice::init();
    let ble_device = BLEDevice::take();

    info!("[BLE] Scanning 10s for Plaud Note...");
    let fallback_candidate: Mutex<Option<DiscoveredPlaud>> = Mutex::new(None);
    let mut ble_scan = BLEScan::new();
    ble_scan.active_scan(true).interval(100).window(99);

    let matched = ble_scan
        .start(ble_device, 10_000, |device, data| {
            let name = data
                .name()
                .map(|n| n.to_str_lossy().into_owned())
                .unwrap_or_default();
            let named_plaud = name.to_ascii_lowercase().contains("plaud");
            let has_uuid = data.is_advertising_service(&ADVERT_UUID)
                || data.is_advertising_service(&SERVICE_UUID);
            let advert = data
                .manufacture_data()
                .and_then(|mfr| parse_manufacturer_data(mfr.company_identifier, mfr.payload));

            if !(named_plaud || has_uuid || advert.is_some()) {
                return None;
            }

            let candidate = DiscoveredPlaud {
                addr: device.addr(),
                name: if name.is_empty() {
                    "Plaud".to_string()
                } else {
                    name
                },
                rssi: i32::from(device.rssi()),
                advert: advert.clone(),
            };

            if let Some(ref adv) = advert {
                info!(
                    "[BLE] Found {} [{}] RSSI={} dBm | model={} serial={} proto={:?} company=0x{:04X}",
                    candidate.name,
                    candidate.addr,
                    candidate.rssi,
                    adv.model,
                    adv.serial,
                    adv.protocol_version,
                    adv.company_id
                );
                if target_serial.is_none_or(|wanted| adv.serial == wanted) {
                    return Some(candidate);
                }
            } else {
                // Save name/UUID-only match as fallback if manufacturer data never arrives.
                if let Ok(mut slot) = fallback_candidate.lock() {
                    if slot.is_none() {
                        info!(
                            "[BLE] Saw candidate {} [{}] RSSI={} dBm (waiting for manufacturer data)",
                            candidate.name, candidate.addr, candidate.rssi
                        );
                        *slot = Some(candidate);
                    }
                }
            }
            None
        })
        .await
        .map_err(|e| anyhow::anyhow!("BLE scan failed: {e:?}"))?;

    let found = match matched {
        Some(dev) => dev,
        None => match fallback_candidate.into_inner().ok().flatten() {
            Some(dev) if target_serial.is_none() => dev,
            _ => {
                info!("[BLE] No Plaud Note found advertising nearby.");
                return Ok(BlePhaseOutcome::NotFound);
            }
        },
    };

    let serial = found
        .advert
        .as_ref()
        .map(|a| a.serial.clone())
        .or_else(|| target_serial.map(str::to_string));
    let mut port_version = found
        .advert
        .as_ref()
        .and_then(|a| a.protocol_version)
        .unwrap_or(10);

    if bind_token.is_empty() {
        info!(
            "[BLE] Discovery-only mode succeeded! serial={} proto={} fallback_ssid={}",
            serial.as_deref().unwrap_or("unknown"),
            port_version,
            serial
                .as_deref()
                .map(fallback_wifi_ssid)
                .unwrap_or_else(|| "unknown".into())
        );
        info!("[BLE] Set PLAUD_BIND_TOKEN in firmware/.env and rebuild to test full BLE + Wi-Fi Fast Transfer.");
        return Ok(BlePhaseOutcome::DiscoveryOnly);
    }

    if port_version >= 20 {
        bail!(
            "Plaud advertises protocol {port_version} (encrypted Protocol 20), which requires RSA keys. \
             This C3 prototype build is configured for plaintext Protocol 10 (`V0095`)."
        );
    }

    info!(
        "[BLE] Connecting to {} [{}] (serial={}, proto={port_version})...",
        found.name,
        found.addr,
        serial.as_deref().unwrap_or("unknown")
    );

    let mut client = ble_device.new_client();
    client
        .connect(&found.addr)
        .await
        .map_err(|e| anyhow::anyhow!("BLE connect failed: {e:?}"))?;

    let service = client
        .get_service(SERVICE_UUID)
        .await
        .map_err(|e| anyhow::anyhow!("BLE service 0x1910 not found: {e:?}"))?;

    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    {
        let notify_char = service
            .get_characteristic(NOTIFY_UUID)
            .await
            .map_err(|e| anyhow::anyhow!("BLE notify char 0x2BB0 not found: {e:?}"))?;
        notify_char
            .on_notify(move |data| {
                let _ = tx.send(data.to_vec());
            })
            .subscribe_notify(false)
            .await
            .map_err(|e| anyhow::anyhow!("subscribing to 0x2BB0 notifications failed: {e:?}"))?;
    }

    let write_char = service
        .get_characteristic(WRITE_UUID)
        .await
        .map_err(|e| anyhow::anyhow!("BLE write char 0x2BB1 not found: {e:?}"))?;

    // Brief settle for MTU / CCCD negotiation before the first write.
    FreeRtos::delay_ms(250);

    // 1. Handshake (cmd 1, handling GET_SSN cmd 2 if requested)
    let hs_pkt = ble::build_handshake(bind_token, port_version, false);
    let mut rsp = None;
    for attempt in 1..=2 {
        write_ble(write_char, &hs_pkt).await?;
        match recv_cmd(write_char, &rx, &[cmd::HANDSHAKE, cmd::GET_SSN], Duration::from_secs(5)).await {
            Ok(p) => {
                rsp = Some(p);
                break;
            }
            Err(_) if attempt == 1 => {
                warn!("[BLE] No handshake reply on attempt 1; retrying...");
            }
            Err(e) => {
                // Let the Plaud Note finish processing OpenWifiRsp before tearing down BLE.
    FreeRtos::delay_ms(300);
    let _ = client.disconnect();
    FreeRtos::delay_ms(300);
                return Err(e).context("BLE handshake failed");
            }
        }
    }
    let mut rsp = rsp.expect("handshake response");
    if ble::response_cmd(&rsp) == Some(cmd::GET_SSN) {
        info!("[BLE] Device requested second handshake (GET_SSN); sending P=1...");
        let hs2 = ble::build_handshake(bind_token, port_version, true);
        write_ble(write_char, &hs2).await?;
        rsp = recv_cmd(write_char, &rx, &[cmd::HANDSHAKE], Duration::from_secs(10)).await?;
    }
    let handshake = ble::parse_handshake_response(&rsp)?;
    port_version = handshake.port_version;
    info!(
        "[BLE] Handshake OK: port_version={} channels={} wifi_supported={} ogg_audio={}",
        handshake.port_version, handshake.channels, handshake.wifi_supported, handshake.ogg_audio
    );

    if !handshake.wifi_supported {
        // Let the Plaud Note finish processing OpenWifiRsp before tearing down BLE.
    FreeRtos::delay_ms(300);
    let _ = client.disconnect();
    FreeRtos::delay_ms(300);
        bail!("Plaud Note reported wifi_supported=false");
    }

    // 2. List recordings over BLE (cmd 26)
    let (ble_sessions, ble_list_ok) = match list_sessions_ble(write_char, &rx, port_version).await {
        Ok(list) => {
            info!("[BLE] Device reports {} recording(s) over BLE.", list.len());
            for s in list.iter().take(10) {
                let synced = storage.is_some_and(|sd| sd.is_pulled(s.session_id));
                info!(
                    "  [BLE rec] session={} size={} bytes scene={} {}",
                    s.session_id,
                    s.size,
                    s.scene,
                    if synced { "[already in SD ledger]" } else { "[NEW]" }
                );
            }
            (list, true)
        }
        Err(e) => {
            warn!("[BLE] GetRecSessions failed ({e:#}); continuing to OpenWifiReq anyway...");
            (Vec::new(), false)
        }
    };

    // Battery optimization: if SD storage is mounted and every recording reported by BLE is
    // already in the sync ledger, skip booting the Plaud's Wi-Fi hotspot altogether!
    if ble_list_ok {
        if let Some(sd) = storage {
            let new_count = ble_sessions
                .iter()
                .filter(|s| !sd.is_pulled(s.session_id))
                .count();
            if new_count == 0 {
                info!(
                    "[BLE] All {} recording(s) already in SD ledger — skipping OpenWifiReq!",
                    ble_sessions.len()
                );
                FreeRtos::delay_ms(200);
                let _ = client.disconnect();
                FreeRtos::delay_ms(200);
                return Ok(BlePhaseOutcome::AllSynced {
                    serial,
                    ble_sessions: ble_sessions.len(),
                });
            }
            info!("[BLE] Found {new_count} new recording(s) to pull over Wi-Fi Fast Transfer.");
        }
    }

    // 3. Trigger Wi-Fi Fast Transfer hotspot (cmd 10)
    info!("[BLE] Sending OpenWifiReq (cmd 10)...");
    write_ble(write_char, &ble::build_open_wifi()).await?;
    let open_pkt = recv_cmd(write_char, &rx, &[cmd::OPEN_WIFI], Duration::from_secs(15)).await?;
    let open_rsp = ble::parse_open_wifi_response(&open_pkt)?;
    info!(
        "[BLE] OpenWifiRsp: status={} ({}) ssid={:?}",
        open_rsp.status,
        open_rsp.status_message(),
        open_rsp.ssid
    );

    // Let the Plaud Note finish processing OpenWifiRsp before tearing down BLE.
    FreeRtos::delay_ms(300);
    let _ = client.disconnect();
    FreeRtos::delay_ms(300);

    if open_rsp.status != 0 && open_rsp.status != 2 {
        bail!(
            "Plaud refused OpenWifiReq (status={}: {})",
            open_rsp.status,
            open_rsp.status_message()
        );
    }

    let wifi_ssid = open_rsp
        .ssid
        .or_else(|| serial.as_deref().map(fallback_wifi_ssid))
        .context("could not determine Plaud hotspot SSID (missing in OpenWifiRsp and serial)")?;
    let wifi_password = open_rsp
        .password
        .or_else(|| serial.as_deref().map(fallback_wifi_password))
        .context("could not determine Plaud hotspot password (missing in OpenWifiRsp and serial)")?;

    Ok(BlePhaseOutcome::WifiTriggered(WifiTriggerResult {
        serial,
        port_version,
        handshake,
        ble_sessions,
        wifi_ssid,
        wifi_password,
    }))
}

async fn write_ble(write_char: &mut BLERemoteCharacteristic, data: &[u8]) -> Result<()> {
    if write_char.write_value(data, false).await.is_err() {
        write_char
            .write_value(data, true)
            .await
            .map_err(|e| anyhow::anyhow!("BLE write failed: {e:?}"))?;
    }
    Ok(())
}

async fn recv_cmd(
    write_char: &mut BLERemoteCharacteristic,
    rx: &mpsc::Receiver<Vec<u8>>,
    want: &[u16],
    timeout: Duration,
) -> Result<Vec<u8>> {
    let deadline = Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            bail!("timed out waiting for BLE response {want:?}");
        }
        let pkt = rx
            .recv_timeout(rem)
            .with_context(|| format!("timed out waiting for BLE response {want:?}"))?;

        if let Some((ev_type, ev_seq)) = ble::parse_device_event_ack(&pkt) {
            let ack = ble::build_event_ack(ev_type, ev_seq);
            let _ = write_ble(write_char, &ack).await;
            continue;
        }

        if let Some(c) = ble::response_cmd(&pkt) {
            if want.contains(&c) {
                return Ok(pkt);
            }
            info!(
                "[BLE] Ignoring unsolicited cmd {} ({})",
                c,
                format_hex_preview(&pkt, 16)
            );
        }
    }
}

async fn list_sessions_ble(
    write_char: &mut BLERemoteCharacteristic,
    rx: &mpsc::Receiver<Vec<u8>>,
    port_version: u16,
) -> Result<Vec<RecordingSession>> {
    write_ble(write_char, &ble::build_session_list(now_unix_secs_u32(), 0, 0)).await?;

    let mut files = Vec::new();
    let mut total: Option<u16> = None;
    while total.is_none_or(|t| files.len() < t as usize) {
        let pkt = recv_cmd(write_char, rx, &[cmd::GET_REC_SESSIONS], Duration::from_secs(12)).await?;
        let page = ble::parse_session_list_page(&pkt, port_version)?;
        if total.is_none() {
            total = Some(page.total);
        }
        if page.offset as usize != files.len() {
            continue;
        }
        if page.entries.is_empty() {
            break;
        }
        files.extend(page.entries);
    }
    Ok(files)
}
