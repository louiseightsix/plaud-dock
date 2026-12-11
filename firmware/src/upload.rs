//! Phase C: Home Wi-Fi STA join + streaming HTTPS upload of buffered `.ogg` recordings from
//! microSD to the Cloudflare Worker (`POST /upload`), updating `ledger.json` on `200 OK`.

use std::fs::File;
use std::io::Read;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use esp_idf_svc::hal::delay::FreeRtos;
use esp_idf_svc::http::client::{Configuration as HttpConfig, EspHttpConnection};
use esp_idf_svc::http::Method;
use esp_idf_svc::sys as esp_idf_sys;
use esp_idf_svc::wifi::{AuthMethod, BlockingWifi, ClientConfiguration, Configuration, EspWifi};
use log::{error, info, warn};
use serde::Deserialize;

use crate::storage::{LedgerEntry, SdStorage};

const FALLBACK_UNIX_SECS: u64 = 1_765_000_000;
const UPLOAD_CHUNK_BYTES: usize = 4 * 1024;
const PLAUD_OPUS_FRAME_BYTES: u64 = 80;

fn now_unix_secs() -> u64 {
    let sys = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    sys.max(FALLBACK_UNIX_SECS)
}

#[derive(Debug, Default, Clone)]
pub struct UploadSummary {
    pub attempted: usize,
    pub uploaded: usize,
    pub duplicates: usize,
    pub failed: usize,
}

#[derive(Debug, Deserialize)]
struct WorkerUploadResponse {
    #[serde(default)]
    status: String,
    #[serde(default)]
    key: Option<String>,
    #[serde(default, rename = "workflowId")]
    workflow_id: Option<String>,
}

/// Normalize `WORKER_UPLOAD_URL` so both `https://foo.workers.dev` and
/// `https://foo.workers.dev/upload` work cleanly.
fn normalize_upload_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.ends_with("/upload") || trimmed.contains("/upload?") {
        trimmed.to_string()
    } else if let Some((base, query)) = trimmed.split_once('?') {
        format!("{}/upload?{query}", base.trim_end_matches('/'))
    } else {
        format!("{trimmed}/upload")
    }
}

/// Estimate Plaud recording duration in whole seconds from raw bare 80-byte 20 ms Opus frames.
fn estimate_duration_secs(raw_bytes: u64) -> Option<u64> {
    let frames = raw_bytes / PLAUD_OPUS_FRAME_BYTES;
    if frames == 0 {
        return None;
    }
    let ms = frames.saturating_mul(20);
    Some(ms.div_ceil(1000).max(1))
}

/// Join home Wi-Fi and upload all pending `.ogg` recordings buffered in `SdStorage`.
///
/// Always disconnects and stops Wi-Fi before returning so subsequent BLE scans or deep sleep
/// get a clean radio state.
pub fn upload_pending_recordings(
    wifi: &mut BlockingWifi<EspWifi<'static>>,
    home_ssid: &str,
    home_pass: &str,
    worker_url: &str,
    worker_token: &str,
    fallback_serial: Option<&str>,
    tx_power_qdbm: i8,
    storage: &mut SdStorage,
) -> Result<UploadSummary> {
    let pending = storage.pending_uploads();
    if pending.is_empty() {
        info!("[Upload] No pending recordings on microSD — skipping home Wi-Fi.");
        return Ok(UploadSummary::default());
    }

    let upload_url = normalize_upload_url(worker_url);
    info!(
        "[Upload] {} pending recording(s) on SD; joining home Wi-Fi '{}'...",
        pending.len(),
        home_ssid
    );

    connect_home_wifi(wifi, home_ssid, home_pass, tx_power_qdbm)?;

    let mut summary = UploadSummary::default();
    let mut last_err: Option<anyhow::Error> = None;

    for entry in &pending {
        summary.attempted += 1;
        match upload_single_recording(entry, &upload_url, worker_token, fallback_serial, storage) {
            Ok(outcome) => {
                if outcome.duplicate {
                    summary.duplicates += 1;
                } else {
                    summary.uploaded += 1;
                }
            }
            Err(e) => {
                summary.failed += 1;
                error!(
                    "[Upload] Failed session {} ({}): {e:#}",
                    entry.session_id, entry.filename
                );
                last_err = Some(e);
            }
        }
    }

    let _ = wifi.disconnect();
    let _ = wifi.stop();
    info!("[Upload] Disconnected from home Wi-Fi.");

    info!(
        "[Upload] Summary: attempted={} uploaded={} duplicates={} failed={}",
        summary.attempted, summary.uploaded, summary.duplicates, summary.failed
    );

    if summary.failed > 0 && summary.uploaded == 0 && summary.duplicates == 0 {
        if let Some(err) = last_err {
            return Err(err);
        }
    }

    Ok(summary)
}

fn connect_home_wifi(
    wifi: &mut BlockingWifi<EspWifi<'static>>,
    ssid: &str,
    password: &str,
    tx_power_qdbm: i8,
) -> Result<()> {
    wifi.set_configuration(&Configuration::Client(ClientConfiguration::default()))?;
    wifi.start()?;

    let rc = unsafe { esp_idf_sys::esp_wifi_set_max_tx_power(tx_power_qdbm) };
    if rc == 0 {
        info!(
            "[Upload Wi-Fi] Set max TX power to {} ({:.2} dBm)",
            tx_power_qdbm,
            f32::from(tx_power_qdbm) * 0.25
        );
    } else {
        warn!("[Upload Wi-Fi] esp_wifi_set_max_tx_power({tx_power_qdbm}) returned {rc}");
    }

    // Scan once to auto-detect exact auth method & channel (supports WPA2, WPA2/WPA3, open).
    let mut detected_channel: Option<u8> = None;
    let mut detected_auth: Option<AuthMethod> = None;
    match wifi.scan() {
        Ok(aps) => {
            if let Some(ap) = aps.iter().find(|ap| ap.ssid.as_str() == ssid) {
                info!(
                    "[Upload Wi-Fi] Found '{}' ch={} rssi={}dBm auth={:?}",
                    ap.ssid, ap.channel, ap.signal_strength, ap.auth_method
                );
                detected_channel = Some(ap.channel);
                detected_auth = ap.auth_method;
            } else {
                warn!("[Upload Wi-Fi] '{}' not seen in initial scan; trying direct connect...", ssid);
            }
        }
        Err(e) => warn!("[Upload Wi-Fi] scan failed ({e:?}); trying direct connect..."),
    }

    let auth_method = if password.is_empty() {
        AuthMethod::None
    } else {
        detected_auth.unwrap_or(AuthMethod::WPA2Personal)
    };

    let wifi_config = Configuration::Client(ClientConfiguration {
        ssid: ssid
            .try_into()
            .map_err(|_| anyhow::anyhow!("Home Wi-Fi SSID too long: {ssid}"))?,
        password: password
            .try_into()
            .map_err(|_| anyhow::anyhow!("Home Wi-Fi password too long"))?,
        auth_method,
        channel: detected_channel,
        ..Default::default()
    });
    wifi.set_configuration(&wifi_config)?;

    let mut connected = false;
    for attempt in 1..=3 {
        info!(
            "[Upload Wi-Fi] Connecting to '{}' (ch={detected_channel:?} auth={auth_method:?}, attempt {attempt}/3)...",
            ssid
        );
        match wifi.connect() {
            Ok(()) => match wifi.wait_netif_up() {
                Ok(()) => {
                    connected = true;
                    break;
                }
                Err(e) => warn!("[Upload Wi-Fi] wait_netif_up failed on attempt {attempt}: {e:?}"),
            },
            Err(e) => warn!("[Upload Wi-Fi] connect attempt {attempt} failed: {e:?}"),
        }
        FreeRtos::delay_ms(1500);
    }

    if !connected {
        let _ = wifi.stop();
        bail!("Failed to connect to home Wi-Fi '{ssid}' after 3 attempts");
    }

    let ip_info = wifi.wifi().sta_netif().get_ip_info()?;
    info!(
        "[Upload Wi-Fi] Connected! IP={} gw={} dns={:?}",
        ip_info.ip, ip_info.subnet.gateway, ip_info.dns
    );
    Ok(())
}

struct SingleUploadOutcome {
    duplicate: bool,
}

fn upload_single_recording(
    entry: &LedgerEntry,
    upload_url: &str,
    worker_token: &str,
    fallback_serial: Option<&str>,
    storage: &mut SdStorage,
) -> Result<SingleUploadOutcome> {
    let path = storage.recording_path_for(&entry.filename);
    let mut file =
        File::open(&path).with_context(|| format!("opening SD recording {}", path.display()))?;
    let file_len = file
        .metadata()
        .with_context(|| format!("stat SD recording {}", path.display()))?
        .len();
    if file_len == 0 {
        bail!("SD recording {} is empty (0 bytes)", path.display());
    }

    let auth_header = format!("Bearer {worker_token}");
    let content_length = file_len.to_string();
    let session_id_str = entry.session_id.to_string();
    let serial = entry
        .device_serial
        .as_deref()
        .filter(|s| !s.is_empty())
        .or(fallback_serial)
        .unwrap_or("plaud-note");
    let duration_str = estimate_duration_secs(entry.raw_bytes).map(|d| d.to_string());

    let mut headers: Vec<(&str, &str)> = vec![
        ("Authorization", &auth_header),
        ("Content-Type", "audio/ogg"),
        ("Content-Length", &content_length),
        ("X-Plaud-Session-Id", &session_id_str),
        ("X-Plaud-Serial", serial),
    ];
    if let Some(ref dur) = duration_str {
        headers.push(("X-Plaud-Duration-Sec", dur.as_str()));
    }

    let free_heap = unsafe { esp_idf_sys::esp_get_free_heap_size() };
    info!(
        "[Upload] POST {} | session={} file={} ({} B, free_heap={} B)",
        upload_url, entry.session_id, entry.filename, file_len, free_heap
    );

    let started = Instant::now();
    let http_cfg = HttpConfig {
        crt_bundle_attach: Some(esp_idf_sys::esp_crt_bundle_attach),
        buffer_size: Some(4096),
        buffer_size_tx: Some(4096),
        timeout: Some(Duration::from_secs(60)),
        ..Default::default()
    };
    let mut conn = EspHttpConnection::new(&http_cfg).context("creating HTTPS client")?;
    conn.initiate_request(Method::Post, upload_url, &headers)
        .context("initiating HTTPS POST /upload")?;

    let mut buf = vec![0u8; UPLOAD_CHUNK_BYTES];
    let mut sent_bytes = 0u64;
    let mut next_log_at = 64 * 1024u64;

    loop {
        let n = file
            .read(&mut buf)
            .with_context(|| format!("reading {}", path.display()))?;
        if n == 0 {
            break;
        }
        write_all_http(&mut conn, &buf[..n])?;
        sent_bytes += n as u64;

        if sent_bytes >= next_log_at {
            let kbps = (sent_bytes as f64 / 1024.0) / started.elapsed().as_secs_f64().max(0.001);
            info!(
                "  [Upload {}] {}/{} B ({:.1} KB/s)",
                entry.session_id, sent_bytes, file_len, kbps
            );
            next_log_at += 128 * 1024;
        }
    }

    if sent_bytes != file_len {
        bail!(
            "Short read while uploading {}: sent {sent_bytes}/{file_len} B",
            path.display()
        );
    }

    conn.initiate_response()
        .context("waiting for Worker HTTPS response")?;
    let status = conn.status();

    let mut resp_body = Vec::new();
    let mut resp_buf = [0u8; 512];
    loop {
        let n = conn
            .read(&mut resp_buf)
            .context("reading Worker response body")?;
        if n == 0 {
            break;
        }
        if resp_body.len() < 4096 {
            let take = (4096 - resp_body.len()).min(n);
            resp_body.extend_from_slice(&resp_buf[..take]);
        }
    }

    let body_text = String::from_utf8_lossy(&resp_body);
    if !(200..300).contains(&status) {
        bail!("Worker returned HTTP {status}: {body_text}");
    }

    let parsed = serde_json::from_slice::<WorkerUploadResponse>(&resp_body).ok();
    let resp_status = parsed
        .as_ref()
        .map(|p| p.status.as_str())
        .unwrap_or("ok");
    let duplicate = resp_status == "duplicate";
    let r2_key = parsed.as_ref().and_then(|p| p.key.clone());
    let workflow_id = parsed.as_ref().and_then(|p| p.workflow_id.as_deref());

    let elapsed = started.elapsed();
    let kbps = (sent_bytes as f64 / 1024.0) / elapsed.as_secs_f64().max(0.001);
    info!(
        "[Upload] HTTP {status} ({resp_status}) session={} ({} B in {:.2}s, {:.1} KB/s) key={:?} workflow={:?}",
        entry.session_id,
        sent_bytes,
        elapsed.as_secs_f64(),
        kbps,
        r2_key,
        workflow_id
    );

    storage.mark_uploaded(entry.session_id, now_unix_secs(), r2_key)?;
    Ok(SingleUploadOutcome { duplicate })
}

fn write_all_http(conn: &mut EspHttpConnection, mut data: &[u8]) -> Result<()> {
    while !data.is_empty() {
        let n = conn.write(data).context("streaming HTTPS upload body")?;
        if n == 0 {
            bail!("HTTPS connection closed unexpectedly while streaming upload body");
        }
        data = &data[n..];
    }
    Ok(())
}
