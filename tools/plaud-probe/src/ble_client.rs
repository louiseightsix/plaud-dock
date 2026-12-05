//! Cross-platform BLE client for Plaud Note using `btleplug` + `plaud-protocol`.

use std::collections::BTreeMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use btleplug::api::{
    Central, Manager as _, Peripheral as _, PeripheralProperties, ScanFilter, WriteType,
};
use btleplug::platform::{Adapter, Manager, Peripheral};
use futures_util::StreamExt;
use plaud_protocol::{
    advert::{parse_manufacturer_data, PlaudAdvertisement},
    ble::{
        self, cmd, BleDataPacket, HandshakeResponse, OpenWifiResponse, RecordingSession,
    },
    session::{unlock_protocol20_secret, Fe12Collector, SessionCipher},
    PLAUD_ADVERT_UUID, PLAUD_NOTIFY_UUID, PLAUD_SERVICE_UUID, PLAUD_WRITE_UUID,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::keys::KeyBundle;

const SERVICE_UUID: Uuid = Uuid::from_u128(PLAUD_SERVICE_UUID);
const ADVERT_UUID: Uuid = Uuid::from_u128(PLAUD_ADVERT_UUID);
const NOTIFY_UUID: Uuid = Uuid::from_u128(PLAUD_NOTIFY_UUID);
const WRITE_UUID: Uuid = Uuid::from_u128(PLAUD_WRITE_UUID);

pub struct DiscoveredPlaud {
    pub peripheral: Peripheral,
    pub id: String,
    pub name: String,
    pub rssi: Option<i16>,
    pub advert: Option<PlaudAdvertisement>,
    pub raw_mfr: BTreeMap<u16, Vec<u8>>,
}

async fn get_adapter() -> Result<Adapter> {
    let manager = Manager::new()
        .await
        .context("initializing Bluetooth manager")?;
    let adapters = manager
        .adapters()
        .await
        .context("listing Bluetooth adapters")?;
    adapters
        .into_iter()
        .next()
        .context("no Bluetooth adapter found (on macOS, run plaud-probe directly on the Mac host)")
}

fn looks_like_plaud(props: &PeripheralProperties) -> bool {
    let named = props
        .local_name
        .as_deref()
        .is_some_and(|n| n.to_ascii_lowercase().contains("plaud"));
    let has_uuid = props.services.contains(&SERVICE_UUID) || props.services.contains(&ADVERT_UUID);
    named || has_uuid
}

pub async fn scan_plaud(timeout_secs: u64) -> Result<Vec<DiscoveredPlaud>> {
    let adapter = get_adapter().await?;
    adapter
        .start_scan(ScanFilter::default())
        .await
        .context("starting BLE scan")?;
    tokio::time::sleep(Duration::from_secs(timeout_secs)).await;
    let _ = adapter.stop_scan().await;

    let peripherals = adapter.peripherals().await?;
    let mut found = Vec::new();
    for p in peripherals {
        let Some(props) = p.properties().await.ok().flatten() else {
            continue;
        };
        if !looks_like_plaud(&props) {
            continue;
        }
        let mut advert = None;
        let mut raw_mfr = BTreeMap::new();
        for (&company, bytes) in &props.manufacturer_data {
            raw_mfr.insert(company, bytes.clone());
            if advert.is_none() {
                advert = parse_manufacturer_data(company, bytes);
            }
        }
        let id = format!("{} ({})", p.id(), p.address());
        let name = props.local_name.unwrap_or_else(|| "Plaud".into());
        found.push(DiscoveredPlaud {
            peripheral: p,
            id,
            name,
            rssi: props.rssi,
            advert,
            raw_mfr,
        });
    }
    Ok(found)
}

pub struct PlaudBleSession {
    peripheral: Peripheral,
    write_char: btleplug::api::Characteristic,
    rx: mpsc::UnboundedReceiver<Vec<u8>>,
    pub cipher: Option<SessionCipher>,
    pub port_version: u16,
    pub serial: Option<String>,
    pub handshake: Option<HandshakeResponse>,
    pub debug: bool,
}

impl PlaudBleSession {
    /// Scan, connect, subscribe to `0x2BB0`, optionally run protocol-20 RSA unlock, and handshake.
    pub async fn connect_and_handshake(
        target_serial: Option<&str>,
        bind_token: &str,
        keys: Option<&KeyBundle>,
        initial_port_version: Option<u16>,
        debug: bool,
    ) -> Result<Self> {
        println!("Scanning for Plaud Note over BLE...");
        let devices = scan_plaud(8).await?;
        let chosen = if let Some(sn) = target_serial {
            devices
                .into_iter()
                .find(|d| d.advert.as_ref().is_some_and(|a| a.serial == sn))
                .context(format!("could not find Plaud with serial {sn}"))?
        } else {
            devices
                .into_iter()
                .next()
                .context("no Plaud device found nearby (make sure it is awake and not connected to your phone app)")?
        };

        let serial = chosen
            .advert
            .as_ref()
            .map(|a| a.serial.clone())
            .or_else(|| target_serial.map(str::to_string))
            .or_else(|| keys.and_then(|k| k.serial.clone()));
        let adv_proto = chosen.advert.as_ref().and_then(|a| a.protocol_version);
        let port_version = initial_port_version.or(adv_proto).unwrap_or(20);

        println!(
            "Connecting to {} [{}] (serial={}, proto={port_version})...",
            chosen.name,
            chosen.id,
            serial.as_deref().unwrap_or("unknown")
        );

        let p = chosen.peripheral;
        p.connect().await.context("BLE connect failed")?;
        p.discover_services()
            .await
            .context("BLE service discovery failed")?;

        let chars = p.characteristics();
        let notify_char = chars
            .iter()
            .find(|c| c.uuid == NOTIFY_UUID)
            .cloned()
            .context("missing Plaud notify characteristic 0x2BB0")?;
        let write_char = chars
            .iter()
            .find(|c| c.uuid == WRITE_UUID)
            .cloned()
            .context("missing Plaud write characteristic 0x2BB1")?;

        p.subscribe(&notify_char)
            .await
            .context("subscribing to 0x2BB0 notifications")?;
        // Give CoreBluetooth/BlueZ a brief moment to finish MTU negotiation before first write.
        tokio::time::sleep(Duration::from_millis(250)).await;

        let (tx, rx) = mpsc::unbounded_channel();
        let mut notifications = p.notifications().await?;
        tokio::spawn(async move {
            while let Some(n) = notifications.next().await {
                if n.uuid == NOTIFY_UUID {
                    let _ = tx.send(n.value);
                }
            }
        });

        let mut sess = Self {
            peripheral: p,
            write_char,
            rx,
            cipher: None,
            port_version,
            serial,
            handshake: None,
            debug,
        };

        if let Some(bundle) = keys {
            if port_version >= 20 {
                sess.unlock_protocol_20(bundle).await?;
            }
        } else if port_version >= 20 {
            bail!(
                "device advertises protocol {port_version} (encrypted), but --keys was not provided. Run `plaud-probe provision` first."
            );
        }

        sess.run_handshake(bind_token).await?;
        Ok(sess)
    }

    async fn write_raw(&self, data: &[u8]) -> Result<()> {
        // Prefer WithoutResponse (matches official app & plaude-archiver), fallback to WithResponse.
        if self
            .peripheral
            .write(&self.write_char, data, WriteType::WithoutResponse)
            .await
            .is_err()
        {
            self.peripheral
                .write(&self.write_char, data, WriteType::WithResponse)
                .await
                .context("BLE write failed")?;
        }
        Ok(())
    }

    pub async fn send_packet(&mut self, plaintext: &[u8]) -> Result<()> {
        if self.debug {
            println!("  -> {}", hex::encode(plaintext));
        }
        let wire = match &mut self.cipher {
            Some(c) => c.seal_ble(plaintext)?,
            None => plaintext.to_vec(),
        };
        self.write_raw(&wire).await
    }

    pub async fn recv_packet(&mut self, timeout: Duration) -> Result<Vec<u8>> {
        let raw = tokio::time::timeout(timeout, self.rx.recv())
            .await
            .context("timed out waiting for BLE packet")?
            .context("BLE notification stream closed")?;

        let pkt = match &mut self.cipher {
            Some(c) => c.open(&raw)?,
            None => raw,
        };

        if pkt.len() >= 2 && u16::from_le_bytes([pkt[0], pkt[1]]) == cmd::FE30_ECC_START {
            bail!("device initiated protocol-30 ECC session (0xFE30), not yet supported");
        }

        if let Some((ev_type, ev_seq)) = ble::parse_device_event_ack(&pkt) {
            let ack = ble::build_event_ack(ev_type, ev_seq);
            let _ = self.send_packet(&ack).await;
        }

        if self.debug && pkt.first().copied() != Some(0x02) {
            println!("  <- {}", hex::encode(&pkt));
        }
        Ok(pkt)
    }

    async fn recv_cmd(&mut self, want: &[u16], timeout: Duration) -> Result<Vec<u8>> {
        let deadline = Instant::now() + timeout;
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                bail!("timed out waiting for BLE response {want:?}");
            }
            let pkt = self.recv_packet(rem).await?;
            if let Some(c) = ble::response_cmd(&pkt) {
                if want.contains(&c) {
                    return Ok(pkt);
                }
            }
        }
    }

    async fn unlock_protocol_20(&mut self, bundle: &KeyBundle) -> Result<()> {
        let sig = bundle.signature_for(self.serial.as_deref())?;
        println!("Protocol-20 unlock: sending SN signature ({} bytes)...", sig.len());

        let mut collector = Fe12Collector::new();
        let mut saw_fe11 = false;
        let mut assembled: Option<Vec<u8>> = None;

        let sig_chunks = ble::build_fe_chunks(cmd::FE10_SN_SIGNATURE, sig)?;
        for (i, chunk) in sig_chunks.iter().enumerate() {
            self.write_raw(chunk).await?;
            let wait = if i + 1 < sig_chunks.len() {
                Duration::from_millis(400)
            } else {
                Duration::from_secs(10)
            };
            if let Ok(pkt) = self.recv_packet(wait).await {
                if pkt.len() >= 2 {
                    let op = u16::from_le_bytes([pkt[0], pkt[1]]);
                    if op == cmd::FE11_NEED_PUBLIC_KEY {
                        saw_fe11 = true;
                    } else if op == cmd::FE12_KEY_EXCHANGE {
                        if let Some(blob) = collector.push(&pkt)? {
                            assembled = Some(blob);
                        }
                    }
                }
            }
        }

        if saw_fe11 {
            println!("Device requested user RSA public key (first bind); sending...");
            let pub_chunks =
                ble::build_fe_chunks(cmd::FE12_KEY_EXCHANGE, bundle.rsa_public_pem.as_bytes())?;
            for chunk in &pub_chunks {
                self.write_raw(chunk).await?;
                if let Ok(pkt) = self.recv_packet(Duration::from_millis(400)).await {
                    if pkt.len() >= 2
                        && u16::from_le_bytes([pkt[0], pkt[1]]) == cmd::FE12_KEY_EXCHANGE
                    {
                        if let Some(blob) = collector.push(&pkt)? {
                            assembled = Some(blob);
                        }
                    }
                }
            }
        }

        let deadline = Instant::now() + Duration::from_secs(12);
        while assembled.is_none() {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                bail!("timed out waiting for 0xFE12 session secret chunks");
            }
            let pkt = self.recv_packet(rem).await?;
            if pkt.len() >= 2 && u16::from_le_bytes([pkt[0], pkt[1]]) == cmd::FE12_KEY_EXCHANGE {
                assembled = collector.push(&pkt)?;
            }
        }

        let blob = assembled.unwrap();
        let cipher = unlock_protocol20_secret(&blob, &bundle.rsa_private_key)?;
        self.cipher = Some(cipher);
        println!("Encrypted BLE session established (ChaCha20-Poly1305).");
        Ok(())
    }

    async fn run_handshake(&mut self, bind_token: &str) -> Result<()> {
        let pkt = ble::build_handshake(bind_token, self.port_version, false);
        let mut rsp = None;
        for attempt in 1..=2 {
            self.send_packet(&pkt).await?;
            match self
                .recv_cmd(&[cmd::HANDSHAKE, cmd::GET_SSN], Duration::from_secs(5))
                .await
            {
                Ok(p) => {
                    rsp = Some(p);
                    break;
                }
                Err(_) if attempt == 1 => {
                    eprintln!("  No handshake reply on attempt 1 (MTU settle); retrying...");
                }
                Err(e) => return Err(e),
            }
        }
        let mut rsp = rsp.expect("handshake response");
        if ble::response_cmd(&rsp) == Some(cmd::GET_SSN) {
            println!("Device requested second handshake (GET_SSN)...");
            let pkt2 = ble::build_handshake(bind_token, self.port_version, true);
            self.send_packet(&pkt2).await?;
            rsp = self.recv_cmd(&[cmd::HANDSHAKE], Duration::from_secs(10)).await?;
        }
        let hs = ble::parse_handshake_response(&rsp)?;
        self.port_version = hs.port_version;
        println!(
            "Handshake OK: port_version={}, channels={}, wifi_supported={}, ogg_audio={}",
            hs.port_version, hs.channels, hs.wifi_supported, hs.ogg_audio
        );
        self.handshake = Some(hs);
        Ok(())
    }

    pub async fn list_sessions(&mut self) -> Result<Vec<RecordingSession>> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as u32;
        self.send_packet(&ble::build_session_list(now, 0, 0)).await?;

        let mut files: Vec<RecordingSession> = Vec::new();
        let mut total: Option<u16> = None;
        while total.is_none_or(|t| files.len() < t as usize) {
            let pkt = self
                .recv_cmd(&[cmd::GET_REC_SESSIONS], Duration::from_secs(15))
                .await?;
            let page = ble::parse_session_list_page(&pkt, self.port_version)?;
            if total.is_none() {
                total = Some(page.total);
            }
            if page.offset as usize != files.len() {
                continue;
            }
            files.extend(page.entries);
        }
        Ok(files)
    }

    pub async fn pull_recording_ble(&mut self, rec: &RecordingSession) -> Result<Vec<u8>> {
        let mut data = Vec::with_capacity(rec.size as usize);
        let mut restarts = 0u32;

        loop {
            let start_pos = data.len() as u32;
            self.send_packet(&ble::build_sync_file_start(
                rec.session_id,
                start_pos,
                rec.size,
            ))
            .await?;

            let head = self
                .recv_cmd(&[cmd::SYNC_FILE_START], Duration::from_secs(15))
                .await?;
            if head.len() > 7 && head[7] > 0 {
                bail!("device refused BLE sync for {} (status={})", rec.session_id, head[7]);
            }

            let mut gap = false;
            loop {
                let pkt = match self.recv_packet(Duration::from_secs(20)).await {
                    Ok(p) => p,
                    Err(_) => {
                        gap = true;
                        break;
                    }
                };
                if ble::response_cmd(&pkt) == Some(cmd::SYNC_FILE_TAIL_OR_STOP) {
                    break;
                }
                if pkt.first().copied() != Some(0x02) {
                    continue;
                }
                match ble::parse_ble_data_packet(&pkt, self.port_version)? {
                    BleDataPacket::EndOfFile { .. } => break,
                    BleDataPacket::Chunk {
                        session_id,
                        offset,
                        data: chunk,
                    } => {
                        if let Some(sid) = session_id {
                            if sid != rec.session_id {
                                continue;
                            }
                        }
                        let pos = data.len() as u32;
                        if offset < pos {
                            continue;
                        }
                        if offset > pos {
                            gap = true;
                            break;
                        }
                        data.extend_from_slice(chunk);
                        if rec.size > 0 {
                            eprint!(
                                "\r  [BLE] session {}: {}/{} bytes ({:.1}%)",
                                rec.session_id,
                                data.len(),
                                rec.size,
                                (data.len() as f64 * 100.0) / (rec.size as f64)
                            );
                        }
                    }
                }
            }
            eprintln!();

            if !gap && (rec.size == 0 || data.len() == rec.size as usize) {
                return Ok(data);
            }
            restarts += 1;
            if restarts > 5 {
                bail!(
                    "BLE transfer incomplete after retries: got {}/{} bytes",
                    data.len(),
                    rec.size
                );
            }
            eprintln!("  Gap/stall at {} bytes — resuming...", data.len());
            let _ = self.send_packet(&ble::build_sync_file_stop()).await;
            let _ = self
                .recv_cmd(&[cmd::SYNC_FILE_STOP_RSP_OR_DELETE], Duration::from_secs(3))
                .await;
        }
    }

    /// Trigger Wi-Fi Fast Transfer (`OpenWifiReq`, cmd 10) and return the hotspot credentials
    /// plus the cloned Wi-Fi `SessionCipher` (continuing the BLE AEAD keys & tx_seq).
    pub async fn open_wifi(&mut self) -> Result<(OpenWifiResponse, Option<SessionCipher>)> {
        // Save session cipher before sending OpenWifiReq? No — OpenWifiReq itself increments
        // BLE tx_seq, and `WifiAgentImpl.saveEncryptionKeys` captures `z.M` right after BLE
        // is ready. Cloning after sending `OpenWifiReq` ensures Wi-Fi starts strictly after it.
        println!("Sending OpenWifiReq (cmd 10) over BLE...");
        self.send_packet(&ble::build_open_wifi()).await?;
        let rsp_pkt = self
            .recv_cmd(&[cmd::OPEN_WIFI], Duration::from_secs(15))
            .await?;
        let rsp = ble::parse_open_wifi_response(&rsp_pkt)?;
        let wifi_cipher = self.cipher.as_ref().map(SessionCipher::into_wifi_session);
        Ok((rsp, wifi_cipher))
    }

    pub async fn disconnect(&self) {
        let _ = self.peripheral.disconnect().await;
    }
}
