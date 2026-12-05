//! Plaud Wi-Fi Fast Transfer client/server for ESP32-C3.
//!
//! 1. Joins the Plaud Note's temporary 2.4 GHz Wi-Fi AP (`Plaud<last4>`).
//! 2. Listens as a WebSocket server on `0.0.0.0:8081` (Plaud Note connects outbound).
//! 3. Exchanges `SayHello` -> `Handshake` -> `GetFileList` -> `FileSync` (streaming verification).

use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use esp_idf_svc::hal::delay::FreeRtos;
use esp_idf_svc::sys as esp_idf_sys;
use esp_idf_svc::wifi::{AuthMethod, BlockingWifi, ClientConfiguration, Configuration, EspWifi};
use log::{info, warn};
use plaud_protocol::{
    audio::{is_plaud_encrypted_file, opus_frames_look_valid},
    ble::RecordingSession,
    wifi::{
        self, msg_type, FileSyncContentMeta, FileSyncStatusRsp, HeartbeatPing, SayHello,
        WifiHandshakeRsp, WifiPdu,
    },
    PLAUD_WIFI_WS_PORT,
};
use tungstenite::{
    protocol::WebSocketConfig,
    Message, WebSocket,
};

const FALLBACK_UNIX_SECS: u64 = 1_765_000_000;

fn now_unix_secs() -> u64 {
    let sys = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    sys.max(FALLBACK_UNIX_SECS)
}

#[derive(Debug, Clone)]
pub struct StreamPullReport {
    pub session_id: u32,
    pub expected_bytes: u64,
    pub received_bytes: u64,
    pub elapsed_ms: u64,
    pub throughput_kbps: f64,
    pub format_summary: String,
}

#[derive(Debug, Clone)]
pub struct WifiTransferSummary {
    pub device_sn: String,
    pub device_version: String,
    pub recordings_found: usize,
    pub pulled_reports: Vec<StreamPullReport>,
}

/// Join the Plaud Note's 2.4 GHz AP and run the port-8081 WebSocket Fast Transfer session.
pub fn run_plaud_wifi_transfer(
    wifi: &mut BlockingWifi<EspWifi<'static>>,
    ssid: &str,
    password: &str,
    bind_token: &str,
    pull_limit: usize,
    tx_power_qdbm: i8,
) -> Result<WifiTransferSummary> {
    // Give the Plaud Note a moment to finish bringing up its 2.4 GHz AP after OpenWifiReq.
    info!("[Wi-Fi] Waiting 2s for Plaud Note hotspot '{ssid}' to boot...");
    FreeRtos::delay_ms(2000);

    // Start in STA mode first so we can scan for the Plaud hotspot and detect its exact channel & auth method.
    wifi.set_configuration(&Configuration::Client(ClientConfiguration::default()))?;
    wifi.start()?;

    // Tune TX power for ESP32-C3 SuperMini ceramic antenna stability (default 34 = 8.5 dBm).
    let rc = unsafe { esp_idf_sys::esp_wifi_set_max_tx_power(tx_power_qdbm) };
    if rc == 0 {
        info!(
            "[Wi-Fi] Set max TX power to {} ({:.2} dBm)",
            tx_power_qdbm,
            f32::from(tx_power_qdbm) * 0.25
        );
    } else {
        warn!("[Wi-Fi] esp_wifi_set_max_tx_power({tx_power_qdbm}) returned {rc}");
    }

    let mut matched_ap: Option<(String, u8, Option<AuthMethod>, i8)> = None;
    for scan_try in 1..=6 {
        info!("[Wi-Fi] Scanning 2.4 GHz for '{ssid}' (scan {scan_try}/6)...");
        match wifi.scan() {
            Ok(mut aps) => {
                aps.sort_by(|a, b| b.signal_strength.cmp(&a.signal_strength));
                info!("[Wi-Fi] Scan found {} AP(s).", aps.len());
                for ap in aps.iter().take(6) {
                    info!(
                        "  [AP] ssid='{}' ch={} rssi={}dBm auth={:?}",
                        ap.ssid, ap.channel, ap.signal_strength, ap.auth_method
                    );
                }
                if let Some(found) = aps
                    .iter()
                    .find(|ap| ap.ssid.as_str().eq_ignore_ascii_case(ssid))
                {
                    info!(
                        "[Wi-Fi] Matched Plaud AP '{}': ch={} rssi={}dBm auth={:?}",
                        found.ssid, found.channel, found.signal_strength, found.auth_method
                    );
                    matched_ap = Some((
                        found.ssid.to_string(),
                        found.channel,
                        found.auth_method,
                        found.signal_strength,
                    ));
                    break;
                }
            }
            Err(e) => {
                warn!("[Wi-Fi] scan {scan_try} error: {e:?}");
            }
        }
        FreeRtos::delay_ms(2000);
    }

    let (actual_ssid, channel, detected_auth) = match matched_ap {
        Some((real_ssid, ch, auth, _rssi)) => (real_ssid, Some(ch), auth),
        None => {
            warn!("[Wi-Fi] '{ssid}' not seen in scans; attempting direct connect anyway...");
            (ssid.to_string(), None, None)
        }
    };

    let auth_method = detected_auth.unwrap_or(AuthMethod::WPA2Personal);
    let client_password = if auth_method == AuthMethod::None {
        ""
    } else {
        password
    };

    let wifi_config = Configuration::Client(ClientConfiguration {
        ssid: actual_ssid
            .as_str()
            .try_into()
            .map_err(|_| anyhow::anyhow!("Plaud SSID too long: {actual_ssid}"))?,
        password: client_password
            .try_into()
            .map_err(|_| anyhow::anyhow!("Plaud password too long"))?,
        auth_method,
        channel,
        ..Default::default()
    });
    wifi.set_configuration(&wifi_config)?;

    let mut connected = false;
    for attempt in 1..=4 {
        info!(
            "[Wi-Fi] Connecting to Plaud AP '{actual_ssid}' (ch={channel:?} auth={auth_method:?}, attempt {attempt}/4)..."
        );
        match wifi.connect() {
            Ok(()) => {
                if let Err(e) = wifi.wait_netif_up() {
                    warn!("[Wi-Fi] wait_netif_up failed on attempt {attempt}: {e:?}");
                } else {
                    connected = true;
                    break;
                }
            }
            Err(e) => {
                warn!("[Wi-Fi] connect attempt {attempt} failed: {e:?}");
            }
        }
        FreeRtos::delay_ms(1500);
    }

    if !connected {
        let _ = wifi.stop();
        bail!("Failed to connect to Plaud Note hotspot '{ssid}' after 4 attempts");
    }

    let ip_info = wifi.wifi().sta_netif().get_ip_info()?;
    info!(
        "[Wi-Fi] Connected! IP={} gateway={} mask={}",
        ip_info.ip, ip_info.subnet.gateway, ip_info.subnet.mask
    );

    let transfer_res = serve_plaud_websocket(bind_token, pull_limit);

    // Always disconnect & stop Wi-Fi cleanly after the session.
    let _ = wifi.disconnect();
    let _ = wifi.stop();
    info!("[Wi-Fi] Disconnected from Plaud hotspot.");

    transfer_res
}

fn serve_plaud_websocket(bind_token: &str, pull_limit: usize) -> Result<WifiTransferSummary> {
    let bind_addr = format!("0.0.0.0:{PLAUD_WIFI_WS_PORT}");
    let listener = TcpListener::bind(&bind_addr)
        .with_context(|| format!("binding TCP listener on {bind_addr}"))?;
    listener.set_nonblocking(true)?;
    info!("[WS] Listening on ws://{bind_addr} — waiting up to 60s for Plaud Note...");

    let deadline = Instant::now() + Duration::from_secs(60);
    let (stream, peer) = loop {
        match listener.accept() {
            Ok(pair) => break pair,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    bail!("Timed out waiting 60s for Plaud Note to connect to port {PLAUD_WIFI_WS_PORT}");
                }
                FreeRtos::delay_ms(100);
            }
            Err(e) => return Err(e).context("TCP accept failed"),
        }
    };
    drop(listener);

    info!("[WS] Plaud Note connected from {peer}!");
    stream.set_nonblocking(false)?;
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;

    // Keep WebSocket buffers compact so ESP32-C3 (400 KB SRAM) has plenty of headroom.
    let mut ws_cfg = WebSocketConfig::default();
    ws_cfg.read_buffer_size = 8 * 1024;
    ws_cfg.write_buffer_size = 4 * 1024;
    ws_cfg.max_write_buffer_size = 16 * 1024;
    ws_cfg.max_message_size = Some(64 * 1024);
    ws_cfg.max_frame_size = Some(64 * 1024);

    let mut ws = tungstenite::accept_with_config(stream, Some(ws_cfg))
        .map_err(|e| anyhow::anyhow!("WebSocket handshake failed: {e}"))?;
    info!("[WS] WebSocket upgraded cleanly!");

    // 1. Wait for SayHello (type 2)
    let first = recv_pdu(&mut ws)?;
    let (device_sn, device_version) = if first.msg_type == msg_type::SAY_HELLO {
        let hello: SayHello = serde_json::from_value(first.json)?;
        info!(
            "[WS] SayHello: sn={} version={} pVer={}",
            hello.sn, hello.version, hello.p_ver
        );
        (hello.sn, hello.version)
    } else {
        warn!(
            "[WS] Unexpected first message type {}: {}",
            first.msg_type, first.json
        );
        ("unknown".into(), "unknown".into())
    };

    // 2. Send HandshakeRequest (type 1) and wait for HandshakeResponse (type 1)
    send_pdu(
        &mut ws,
        msg_type::HANDSHAKE,
        &wifi::handshake_request(bind_token, now_unix_secs()),
    )?;
    let hs_pdu = recv_pdu(&mut ws)?;
    if hs_pdu.msg_type != msg_type::HANDSHAKE {
        bail!(
            "expected HandshakeResponse (type 1), got type {}: {}",
            hs_pdu.msg_type,
            hs_pdu.json
        );
    }
    let hs: WifiHandshakeRsp = serde_json::from_value(hs_pdu.json)?;
    if hs.status != 0 {
        bail!("Wi-Fi handshake refused (status={})", hs.status);
    }
    info!("[WS] Wi-Fi handshake READY (session={})", hs.session);

    // 3. Request file list (type 11)
    send_pdu(
        &mut ws,
        msg_type::GET_FILE_LIST,
        &wifi::get_file_list_request(now_unix_secs(), 0, false),
    )?;
    let list_pdu = recv_pdu(&mut ws)?;
    if list_pdu.msg_type != msg_type::GET_FILE_LIST {
        bail!(
            "expected FileListResponse (type 11), got type {}: {}",
            list_pdu.msg_type,
            list_pdu.json
        );
    }
    let mut sessions = wifi::parse_wifi_file_list_binary(&list_pdu.binary);
    info!(
        "[WS] File list received: {} recording(s) on Plaud Note.",
        sessions.len()
    );
    for s in &sessions {
        info!(
            "  [Wi-Fi rec] session={} size={} bytes scene={}",
            s.session_id, s.size, s.scene
        );
    }

    // 4. Stage 1 streaming verification: pull smallest recording(s) without buffering the full file in RAM.
    let mut pulled_reports = Vec::new();
    if pull_limit > 0 && !sessions.is_empty() {
        sessions.sort_by_key(|s| s.size);
        for rec in sessions.iter().take(pull_limit) {
            let report = stream_verify_recording(&mut ws, rec)?;
            pulled_reports.push(report);
        }
    }

    let _ = ws.close(None);
    Ok(WifiTransferSummary {
        device_sn,
        device_version,
        recordings_found: sessions.len(),
        pulled_reports,
    })
}

fn stream_verify_recording(
    ws: &mut WebSocket<TcpStream>,
    rec: &RecordingSession,
) -> Result<StreamPullReport> {
    info!(
        "[WS] Streaming session {} ({} bytes) to verify throughput & audio framing (no SD yet)...",
        rec.session_id, rec.size
    );
    send_pdu(
        ws,
        msg_type::FILE_SYNC,
        &wifi::file_sync_request(rec.session_id, rec.scene, 0, rec.size),
    )?;

    let started = Instant::now();
    let mut expected_total = u64::from(rec.size);
    let mut received_bytes = 0u64;
    let mut next_log_at = 32 * 1024u64;
    // Keep only the first 1600 bytes (20 x 80-byte Opus frames) to verify framing cleanly in < 2 KB RAM.
    let mut head_sample = Vec::with_capacity(1600);

    loop {
        let pdu = recv_pdu(ws)?;
        match pdu.msg_type {
            msg_type::FILE_SYNC => {
                let st: FileSyncStatusRsp = serde_json::from_value(pdu.json)?;
                if st.status != 0 {
                    bail!("Wi-Fi FileSync refused (status={})", st.status);
                }
                if st.total > 0 {
                    expected_total = st.total;
                }
            }
            msg_type::FILE_SYNC_CONTENT => {
                let meta: FileSyncContentMeta = serde_json::from_value(pdu.json)?;
                let chunk_len = meta.length.min(pdu.binary.len());
                let chunk = &pdu.binary[..chunk_len];

                if head_sample.len() < 1600 {
                    let take = (1600 - head_sample.len()).min(chunk.len());
                    head_sample.extend_from_slice(&chunk[..take]);
                }

                received_bytes = received_bytes.max(meta.offset + chunk.len() as u64);

                if received_bytes >= next_log_at {
                    let kbps =
                        (received_bytes as f64 / 1024.0) / started.elapsed().as_secs_f64().max(0.001);
                    let free_heap = unsafe { esp_idf_sys::esp_get_free_heap_size() };
                    info!(
                        "  [Pull {}] {}/{} bytes ({:.1} KB/s, free_heap={} B)",
                        rec.session_id, received_bytes, expected_total, kbps, free_heap
                    );
                    next_log_at += 64 * 1024;
                }

                if meta.is_last() || (expected_total > 0 && received_bytes >= expected_total) {
                    break;
                }
            }
            msg_type::WIFI_CLOSE => {
                warn!("[WS] Device sent WIFI_CLOSE mid-transfer: {}", pdu.json);
                break;
            }
            msg_type::UNIVERSAL_ERROR => {
                bail!("Device UniversalError: {}", pdu.json);
            }
            other => {
                info!("[WS] Ignoring message type {other}: {}", pdu.json);
            }
        }
    }

    let elapsed = started.elapsed();
    let elapsed_ms = elapsed.as_millis() as u64;
    let throughput_kbps = (received_bytes as f64 / 1024.0) / elapsed.as_secs_f64().max(0.001);

    let format_summary = if head_sample.starts_with(b"OggS") {
        "Ogg Opus container (OggS)".to_string()
    } else if is_plaud_encrypted_file(&head_sample) {
        "PLAUD.AI encrypted container".to_string()
    } else if opus_frames_look_valid(&head_sample, 80) {
        "Valid bare 80-byte CELT Opus frames (0xB8/0xB9)".to_string()
    } else {
        format!(
            "Unrecognized header ({} sample bytes, first4={:02x?})",
            head_sample.len(),
            &head_sample[..head_sample.len().min(4)]
        )
    };

    info!(
        "[WS] Pull COMPLETE: session={} {}/{} bytes in {:.2}s ({:.1} KB/s) | {}",
        rec.session_id,
        received_bytes,
        expected_total,
        elapsed.as_secs_f64(),
        throughput_kbps,
        format_summary
    );

    Ok(StreamPullReport {
        session_id: rec.session_id,
        expected_bytes: expected_total,
        received_bytes,
        elapsed_ms,
        throughput_kbps,
        format_summary,
    })
}

fn send_pdu(ws: &mut WebSocket<TcpStream>, mtype: u16, json: &serde_json::Value) -> Result<()> {
    let frame = wifi::encode_ws_message(mtype, json, None)?;
    ws.send(Message::Binary(frame.into()))
        .map_err(|e| anyhow::anyhow!("WebSocket send failed: {e}"))?;
    Ok(())
}

fn recv_pdu(ws: &mut WebSocket<TcpStream>) -> Result<WifiPdu> {
    loop {
        let msg = ws
            .read()
            .map_err(|e| anyhow::anyhow!("WebSocket read failed: {e}"))?;
        match msg {
            Message::Binary(data) => {
                let pdu = wifi::decode_ws_message(&data, None)?;
                if pdu.msg_type == msg_type::HEARTBEAT {
                    if let Ok(ping) = serde_json::from_value::<HeartbeatPing>(pdu.json.clone()) {
                        info!(
                            "[WS Heartbeat] battery={}% charging={} voltage={}mV",
                            ping.battery, ping.charging, ping.voltage
                        );
                    }
                    send_pdu(
                        ws,
                        msg_type::HEARTBEAT,
                        &wifi::heartbeat_pong_request(now_unix_secs()),
                    )?;
                    continue;
                }
                return Ok(pdu);
            }
            Message::Ping(p) => {
                ws.send(Message::Pong(p))
                    .map_err(|e| anyhow::anyhow!("WebSocket pong failed: {e}"))?;
            }
            Message::Close(_) => bail!("Plaud Note closed WebSocket connection"),
            _ => continue,
        }
    }
}
