//! microSD FATFS storage and non-destructive `session_id` sync ledger.
//!
//! Layout on `/sdcard`:
//! - `/sdcard/plaud/ledger.json`               — tracks pulled & uploaded Plaud `session_id`s
//! - `/sdcard/plaud/plaud_<session_id>.ogg`    — playable Ogg Opus recording buffered for upload
//! - `/sdcard/plaud/plaud_<session_id>.tmp`    — in-progress download (renamed on clean completion)

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use log::{info, warn};
use serde::{Deserialize, Serialize};

use crate::board::{BoardSdHardware, MountedSdFatfs, SdCardInfo, SD_PINOUT_DESC};

pub const SD_MOUNT_POINT: &str = "/sdcard";
const PLAUD_DIR: &str = "/sdcard/plaud";
const LEDGER_PATH: &str = "/sdcard/plaud/ledger.json";
const LEDGER_TMP_PATH: &str = "/sdcard/plaud/ledger.tmp";
const PROBE_PATH: &str = "/sdcard/plaud/.probe";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedgerEntry {
    pub session_id: u32,
    pub scene: u32,
    #[serde(default)]
    pub device_serial: Option<String>,
    pub raw_bytes: u64,
    pub ogg_bytes: u64,
    pub filename: String,
    pub pulled_at: u64,
    pub uploaded_at: Option<u64>,
    pub r2_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SyncLedger {
    version: u32,
    sessions: BTreeMap<u32, LedgerEntry>,
}

impl Default for SyncLedger {
    fn default() -> Self {
        Self {
            version: 1,
            sessions: BTreeMap::new(),
        }
    }
}

pub struct SdStorage {
    /// Kept alive for the lifetime of `SdStorage`; dropping unmounts `/sdcard`.
    _mounted: MountedSdFatfs,
    pub info: SdCardInfo,
    ledger: SyncLedger,
}

impl SdStorage {
    /// Mount the SPI microSD card, verify read/write/LFN support, and load `ledger.json`.
    pub fn mount(sd_hw: BoardSdHardware) -> Result<Self> {
        info!("[SD] Mounting microSD at {SD_MOUNT_POINT} ({SD_PINOUT_DESC})...");
        let (mounted, info) = sd_hw.mount_fatfs(SD_MOUNT_POINT).with_context(|| {
            format!(
                "microSD mount failed ({SD_PINOUT_DESC}) — check wiring, FAT32 format, and VCC/3V3 power"
            )
        })?;

        info!(
            "[SD] Mounted! card='{}' capacity={} MB sector={} B spi={} kHz",
            info.name, info.capacity_mb, info.sector_size, info.speed_khz
        );

        fs::create_dir_all(PLAUD_DIR)
            .with_context(|| format!("creating directory {PLAUD_DIR}"))?;

        run_rw_self_test()?;
        cleanup_stale_tmp_files();
        let ledger = load_ledger()?;

        let storage = Self {
            _mounted: mounted,
            info,
            ledger,
        };
        storage.log_summary();
        Ok(storage)
    }

    pub fn log_summary(&self) {
        let total = self.ledger.sessions.len();
        let uploaded = self
            .ledger
            .sessions
            .values()
            .filter(|e| e.uploaded_at.is_some())
            .count();
        let pending = total.saturating_sub(uploaded);
        info!(
            "[SD] Ledger ready ({}, {} MB): {total} tracked session(s) ({pending} buffered pending upload, {uploaded} uploaded)",
            self.info.name, self.info.capacity_mb
        );
    }

    /// True if `session_id` has already been uploaded, or is already buffered cleanly on microSD.
    pub fn is_pulled(&self, session_id: u32) -> bool {
        if let Some(entry) = self.ledger.sessions.get(&session_id) {
            if entry.uploaded_at.is_some() {
                return true;
            }
            let path = self.recording_path_for(&entry.filename);
            if path.is_file() {
                return true;
            }
            warn!(
                "[SD] Ledger lists session {session_id} ({}) as buffered, but file is missing — will re-pull.",
                entry.filename
            );
            return false;
        }
        // Fallback: if an `.ogg` already exists on SD from an earlier run, treat as pulled.
        self.final_recording_path(session_id).is_file()
    }

    pub fn filename_for(session_id: u32) -> String {
        format!("plaud_{session_id}.ogg")
    }

    pub fn recording_path_for(&self, filename: &str) -> PathBuf {
        Path::new(PLAUD_DIR).join(filename)
    }

    pub fn final_recording_path(&self, session_id: u32) -> PathBuf {
        self.recording_path_for(&Self::filename_for(session_id))
    }

    pub fn temp_recording_path(&self, session_id: u32) -> PathBuf {
        Path::new(PLAUD_DIR).join(format!("plaud_{session_id}.tmp"))
    }

    /// Finalize a downloaded `.tmp` recording into `plaud_<session_id>.ogg`, verify its `OggS`
    /// header, and persist the updated `ledger.json`.
    pub fn commit_recording(
        &mut self,
        session_id: u32,
        scene: u32,
        device_serial: Option<String>,
        raw_bytes: u64,
        ogg_bytes: u64,
        pulled_at: u64,
    ) -> Result<PathBuf> {
        let tmp_path = self.temp_recording_path(session_id);
        let final_path = self.final_recording_path(session_id);

        // Quick read-back verification before committing into the ledger.
        let meta = fs::metadata(&tmp_path)
            .with_context(|| format!("stat temp recording {}", tmp_path.display()))?;
        if meta.len() < 27 {
            let _ = fs::remove_file(&tmp_path);
            bail!(
                "temp recording {} is too small ({} B)",
                tmp_path.display(),
                meta.len()
            );
        }
        let mut magic = [0u8; 4];
        File::open(&tmp_path)?.read_exact(&mut magic)?;
        if &magic != b"OggS" {
            let _ = fs::remove_file(&tmp_path);
            bail!(
                "temp recording {} does not start with OggS (got {:02x?})",
                tmp_path.display(),
                magic
            );
        }

        // ESP-IDF FATFS `rename` fails with EEXIST if the destination already exists.
        if final_path.exists() {
            fs::remove_file(&final_path)
                .with_context(|| format!("removing existing {}", final_path.display()))?;
        }
        fs::rename(&tmp_path, &final_path).with_context(|| {
            format!(
                "renaming {} -> {}",
                tmp_path.display(),
                final_path.display()
            )
        })?;

        let entry = LedgerEntry {
            session_id,
            scene,
            device_serial,
            raw_bytes,
            ogg_bytes: meta.len().max(ogg_bytes),
            filename: Self::filename_for(session_id),
            pulled_at,
            uploaded_at: None,
            r2_key: None,
        };
        self.ledger.sessions.insert(session_id, entry);
        save_ledger(&self.ledger)?;

        Ok(final_path)
    }

    pub fn pending_uploads(&self) -> Vec<LedgerEntry> {
        self.ledger
            .sessions
            .values()
            .filter(|e| e.uploaded_at.is_none() && self.recording_path_for(&e.filename).is_file())
            .cloned()
            .collect()
    }

    pub fn mark_uploaded(
        &mut self,
        session_id: u32,
        uploaded_at: u64,
        r2_key: Option<String>,
    ) -> Result<()> {
        if let Some(entry) = self.ledger.sessions.get_mut(&session_id) {
            entry.uploaded_at = Some(uploaded_at);
            entry.r2_key = r2_key;
            save_ledger(&self.ledger)?;
        }
        Ok(())
    }
}

fn run_rw_self_test() -> Result<()> {
    const PAYLOAD: &[u8] = b"plaud-dock-sd-ok";
    {
        let mut f = File::create(PROBE_PATH)
            .with_context(|| format!("creating SD self-test probe {PROBE_PATH}"))?;
        f.write_all(PAYLOAD)?;
        f.sync_all()?;
    }
    let mut readback = Vec::new();
    File::open(PROBE_PATH)?.read_to_end(&mut readback)?;
    fs::remove_file(PROBE_PATH)?;

    if readback != PAYLOAD {
        bail!(
            "SD read-back mismatch (expected {} B, got {} B)",
            PAYLOAD.len(),
            readback.len()
        );
    }
    info!("[SD] Read/write/LFN self-test PASSED ({PLAUD_DIR})");
    Ok(())
}

fn cleanup_stale_tmp_files() {
    let Ok(entries) = fs::read_dir(PLAUD_DIR) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("tmp") {
            warn!("[SD] Removing stale partial transfer {}", path.display());
            let _ = fs::remove_file(&path);
        }
    }
}

fn load_ledger() -> Result<SyncLedger> {
    let path = Path::new(LEDGER_PATH);
    if !path.is_file() {
        let ledger = SyncLedger::default();
        save_ledger(&ledger)?;
        return Ok(ledger);
    }
    let raw = fs::read_to_string(path).with_context(|| format!("reading {LEDGER_PATH}"))?;
    match serde_json::from_str::<SyncLedger>(&raw) {
        Ok(ledger) => Ok(ledger),
        Err(e) => {
            warn!("[SD] Failed to parse {LEDGER_PATH} ({e}); starting fresh ledger");
            let ledger = SyncLedger::default();
            save_ledger(&ledger)?;
            Ok(ledger)
        }
    }
}

fn save_ledger(ledger: &SyncLedger) -> Result<()> {
    let json = serde_json::to_string_pretty(ledger).context("serializing sync ledger")?;
    {
        let mut f = File::create(LEDGER_TMP_PATH)
            .with_context(|| format!("creating {LEDGER_TMP_PATH}"))?;
        f.write_all(json.as_bytes())?;
        f.sync_all()?;
    }
    if Path::new(LEDGER_PATH).exists() {
        fs::remove_file(LEDGER_PATH)
            .with_context(|| format!("removing old {LEDGER_PATH}"))?;
    }
    fs::rename(LEDGER_TMP_PATH, LEDGER_PATH)
        .with_context(|| format!("renaming {LEDGER_TMP_PATH} -> {LEDGER_PATH}"))?;
    Ok(())
}
