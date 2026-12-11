//! Local WebSocket server (TCP port 8081) for Plaud Wi-Fi Fast Transfer.
//!
//! After `OpenWifiReq` opens the Plaud hotspot and this machine joins that Wi-Fi network,
//! the Plaud Note connects **outbound** as a WebSocket client to our port `8081`.

use std::collections::HashSet;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use plaud_protocol::{
    ble::RecordingSession,
    session::SessionCipher,
    wifi::{
        self, msg_type, FileSyncContentMeta, FileSyncStatusRsp, HeartbeatPing, SayHello,
        WifiHandshakeRsp, WifiPdu,
    },
};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub struct PulledWifiRecording {
    pub session: RecordingSession,
    pub raw_bytes: Vec<u8>,
}

pub struct WifiServerConfig<'a> {
    pub port: u16,
    pub bind_token: &'a str,
    pub filter_session: Option<u32>,
    pub skip_sessions: &'a HashSet<u32>,
    pub limit: Option<usize>,
    pub list_only: bool,
    pub debug: bool,
}

/// Listen on `0.0.0.0:<port>`, accept the Plaud Note's outbound WebSocket connection,
/// run the Wi-Fi handshake, list files, and pull the requested recordings.
pub async fn run_wifi_fast_transfer_server(
    cfg: WifiServerConfig<'_>,
    mut cipher: Option<SessionCipher>,
) -> Result<Vec<PulledWifiRecording>> {
    let WifiServerConfig {
        port,
        bind_token,
        filter_session,
        skip_sessions,
        limit,
        list_only,
        debug,
    } = cfg;
    let bind_addr = format!("0.0.0.0:{port}");
    let listener = TcpListener::bind(&bind_addr)
        .await
        .with_context(|| format!("binding WebSocket server on {bind_addr}"))?;
    println!("WebSocket server listening on ws://{bind_addr} — waiting for Plaud Note to connect...");

    let (stream, peer_addr) = tokio::time::timeout(Duration::from_secs(120), listener.accept())
        .await
        .context("timed out waiting 120s for Plaud Note to connect to port 8081")??;
    println!("Plaud Note connected from {peer_addr}!");

    let mut ws = tokio_tungstenite::accept_async(stream)
        .await
        .context("WebSocket handshake failed")?;

    // Helper closures implemented as local async functions
    async fn send_pdu(
        ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
        mtype: u16,
        json: serde_json::Value,
        cipher: &mut Option<SessionCipher>,
    ) -> Result<()> {
        let frame = wifi::encode_ws_message(mtype, &json, cipher.as_mut())?;
        ws.send(Message::Binary(frame.into())).await?;
        Ok(())
    }

    async fn recv_pdu(
        ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
        cipher: &mut Option<SessionCipher>,
        timeout: Duration,
        debug: bool,
    ) -> Result<WifiPdu> {
        loop {
            let msg = tokio::time::timeout(timeout, ws.next())
                .await
                .context("timed out waiting for WebSocket frame")?
                .context("WebSocket stream ended")?
                .context("WebSocket receive error")?;
            match msg {
                Message::Binary(data) => {
                    let pdu = wifi::decode_ws_message(&data, cipher.as_mut())?;
                    if debug && pdu.msg_type != msg_type::FILE_SYNC_CONTENT {
                        println!(
                            "  [WS <- type={}] json={} bin={}B",
                            pdu.msg_type,
                            pdu.json,
                            pdu.binary.len()
                        );
                    }
                    if pdu.msg_type == msg_type::HEARTBEAT {
                        if let Ok(ping) = serde_json::from_value::<HeartbeatPing>(pdu.json.clone()) {
                            println!(
                                "  [Wi-Fi Heartbeat] battery={}%, charging={}, {}mV",
                                ping.battery, ping.charging, ping.voltage
                            );
                        }
                        send_pdu(
                            ws,
                            msg_type::HEARTBEAT,
                            wifi::heartbeat_pong_request(now_unix_secs()),
                            cipher,
                        )
                        .await?;
                        continue;
                    }
                    return Ok(pdu);
                }
                Message::Ping(p) => {
                    ws.send(Message::Pong(p)).await?;
                }
                Message::Close(_) => bail!("Plaud closed WebSocket connection"),
                _ => continue,
            }
        }
    }

    // 1. Wait for SayHello (type 2), then send HandshakeRequest (type 1)
    let first = recv_pdu(&mut ws, &mut cipher, Duration::from_secs(30), debug).await?;
    if first.msg_type == msg_type::SAY_HELLO {
        let hello: SayHello = serde_json::from_value(first.json.clone())?;
        println!(
            "Device SayHello: sn={}, version={}, pVer={}",
            hello.sn, hello.version, hello.p_ver
        );
    } else {
        println!(
            "Unexpected first Wi-Fi message type {}: {}",
            first.msg_type, first.json
        );
    }

    send_pdu(
        &mut ws,
        msg_type::HANDSHAKE,
        wifi::handshake_request(bind_token, now_unix_secs()),
        &mut cipher,
    )
    .await?;

    // 2. Wait for HandshakeResponse (type 1)
    let hs_pdu = recv_pdu(&mut ws, &mut cipher, Duration::from_secs(20), debug).await?;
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
    println!("Wi-Fi handshake READY (session={}).", hs.session);

    // 3. Request file list (type 11)
    let uid = now_unix_secs();
    send_pdu(
        &mut ws,
        msg_type::GET_FILE_LIST,
        wifi::get_file_list_request(uid, 0, false),
        &mut cipher,
    )
    .await?;

    let list_pdu = recv_pdu(&mut ws, &mut cipher, Duration::from_secs(20), debug).await?;
    if list_pdu.msg_type != msg_type::GET_FILE_LIST {
        bail!(
            "expected FileListResponse (type 11), got type {}: {}",
            list_pdu.msg_type,
            list_pdu.json
        );
    }
    let sessions = wifi::parse_wifi_file_list_binary(&list_pdu.binary);
    println!("Wi-Fi file list: {} recording(s) on device.", sessions.len());
    for s in &sessions {
        println!(
            "  session={}  size={} bytes  scene={}",
            s.session_id, s.size, s.scene
        );
    }

    if list_only {
        let _ = ws.close(None).await;
        return Ok(Vec::new());
    }

    let mut targets: Vec<RecordingSession> = sessions
        .into_iter()
        .filter(|s| filter_session.is_none_or(|wanted| s.session_id == wanted))
        .filter(|s| {
            if skip_sessions.contains(&s.session_id) {
                println!("  Skipping already-synced session {}", s.session_id);
                false
            } else {
                true
            }
        })
        .collect();
    if let Some(max) = limit {
        targets.truncate(max);
    }

    let mut pulled = Vec::new();
    for rec in targets {
        println!(
            "Pulling session {} ({} bytes) over Wi-Fi Fast Transfer...",
            rec.session_id, rec.size
        );
        send_pdu(
            &mut ws,
            msg_type::FILE_SYNC,
            wifi::file_sync_request(rec.session_id, rec.scene, 0, rec.size),
            &mut cipher,
        )
        .await?;

        let mut buf = Vec::with_capacity(rec.size as usize);
        let mut expected_total = rec.size as u64;
        let started = std::time::Instant::now();

        loop {
            let pdu = recv_pdu(&mut ws, &mut cipher, Duration::from_secs(30), debug).await?;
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
                    let chunk = &pdu.binary[..meta.length.min(pdu.binary.len())];
                    let off = meta.offset as usize;
                    if off == buf.len() {
                        buf.extend_from_slice(chunk);
                    } else if off + chunk.len() > buf.len() {
                        if off > buf.len() {
                            buf.resize(off, 0);
                        }
                        buf.truncate(off);
                        buf.extend_from_slice(chunk);
                    }
                    let elapsed = started.elapsed().as_secs_f64().max(0.001);
                    let kbps = (buf.len() as f64 / 1024.0) / elapsed;
                    eprint!(
                        "\r  [Wi-Fi] session {}: {}/{} bytes ({:.1} KB/s)",
                        rec.session_id,
                        buf.len(),
                        expected_total,
                        kbps
                    );
                    if meta.is_last() || (expected_total > 0 && buf.len() as u64 >= expected_total)
                    {
                        eprintln!();
                        break;
                    }
                }
                msg_type::WIFI_CLOSE => {
                    eprintln!();
                    println!("Device sent WIFI_CLOSE: {}", pdu.json);
                    break;
                }
                msg_type::UNIVERSAL_ERROR => {
                    eprintln!();
                    bail!("Device UniversalError: {}", pdu.json);
                }
                other => {
                    eprintln!("\n  [Wi-Fi] ignoring message type {other}: {}", pdu.json);
                }
            }
        }

        pulled.push(PulledWifiRecording {
            session: rec,
            raw_bytes: buf,
        });
    }

    let _ = ws.close(None).await;
    Ok(pulled)
}
