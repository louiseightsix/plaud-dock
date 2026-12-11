//! plaud-dock ESP32 firmware — autonomous BLE + Wi-Fi Fast Transfer + microSD buffer + cloud upload.
//!
//! Supports both **ESP32 DevKit** (`xtensa-esp32-espidf`) and **ESP32-C3 SuperMini**
//! (`riscv32imc-esp-espidf`); board-specific pins live in `board.rs`.

mod ble;
mod board;
mod config;
mod storage;
mod upload;
mod wifi_transfer;

use anyhow::bail;
use esp_idf_svc::eventloop::EspSystemEventLoop;
use esp_idf_svc::hal::delay::FreeRtos;
use esp_idf_svc::hal::gpio::{Input, PinDriver};
use esp_idf_svc::hal::peripherals::Peripherals;
use esp_idf_svc::nvs::EspDefaultNvsPartition;
use esp_idf_svc::sys as esp_idf_sys;
use esp_idf_svc::wifi::{BlockingWifi, EspWifi};
use log::{error, info, warn};

use crate::ble::BlePhaseOutcome;
use crate::config::FirmwareConfig;
use crate::storage::SdStorage;

fn free_heap_bytes() -> u32 {
    unsafe { esp_idf_sys::esp_get_free_heap_size() }
}

fn ensure_wifi<'a>(
    sys_loop: &EspSystemEventLoop,
    nvs: &EspDefaultNvsPartition,
    modem: &mut Option<esp_idf_svc::hal::modem::Modem<'static>>,
    wifi: &'a mut Option<BlockingWifi<EspWifi<'static>>>,
) -> anyhow::Result<&'a mut BlockingWifi<EspWifi<'static>>> {
    if wifi.is_none() {
        let m = modem
            .take()
            .ok_or_else(|| anyhow::anyhow!("Wi-Fi modem already consumed"))?;
        let esp_wifi = EspWifi::new(m, sys_loop.clone(), Some(nvs.clone()))?;
        *wifi = Some(BlockingWifi::wrap(esp_wifi, sys_loop.clone())?);
    }
    Ok(wifi.as_mut().expect("wifi initialized"))
}

fn main() -> anyhow::Result<()> {
    esp_idf_svc::sys::link_patches();
    esp_idf_svc::log::EspLogger::initialize_default();

    // Give the serial console a brief moment so `espflash monitor` catches startup logs cleanly.
    FreeRtos::delay_ms(board::STARTUP_CONSOLE_DELAY_MS);

    let cfg = FirmwareConfig::from_env();
    info!("========================================");
    info!("  plaud-dock firmware ({})", board::BOARD_NAME);
    info!("========================================");
    let pull_limit_display = match cfg.wifi_pull_limit {
        None => "all".to_string(),
        Some(n) => n.to_string(),
    };
    info!(
        "Config: bind_token={} target_serial={:?} pull_limit={} wifi_tx_power={:.2}dBm cloud_upload={} deep_sleep={}",
        if cfg.bind_token.is_empty() {
            "<empty: scan-only>"
        } else {
            "<configured>"
        },
        cfg.target_serial,
        pull_limit_display,
        f32::from(cfg.wifi_tx_power_qdbm) * 0.25,
        if cfg.cloud_upload_configured() {
            "enabled"
        } else {
            "disabled (missing HOME_WIFI_SSID / WORKER_UPLOAD_URL / WORKER_UPLOAD_TOKEN)"
        },
        if cfg.deep_sleep_after_sync {
            "enabled"
        } else {
            "disabled (BOOT loop)"
        }
    );
    info!("Initial free heap: {} bytes", free_heap_bytes());

    let peripherals = Peripherals::take()?;
    let sys_loop = EspSystemEventLoop::take()?;
    let nvs = EspDefaultNvsPartition::take()?;

    let mut parts = board::init_board(peripherals)?;
    parts.ui.led.blink(2, 120, 120);

    // Mount SPI microSD storage + sync ledger (falls back gracefully to RAM-only verify if absent).
    let mut storage = match SdStorage::mount(parts.sd_hw) {
        Ok(sd) => Some(sd),
        Err(e) => {
            warn!("[SD] microSD unavailable: {e:#}");
            warn!("[SD] Falling back to RAM-only stream verification (recordings will NOT be saved).");
            None
        }
    };
    info!("Post-SD free heap: {} bytes", free_heap_bytes());

    let mut modem = Some(parts.modem);
    let mut wifi: Option<BlockingWifi<EspWifi<'static>>> = None;

    let mut cycle = 1u32;
    loop {
        info!(
            "--- Sync cycle #{cycle} (sd={}, free_heap={} B) ---",
            if storage.is_some() { "mounted" } else { "none" },
            free_heap_bytes()
        );
        parts.ui.led.set_on();

        let cycle_result = run_sync_cycle(
            &cfg,
            &sys_loop,
            &nvs,
            &mut modem,
            &mut wifi,
            storage.as_mut(),
        );
        parts.ui.led.set_off();

        match cycle_result {
            Ok(()) => {
                info!(
                    "Cycle #{cycle} finished cleanly (free_heap={} B).",
                    free_heap_bytes()
                );
                if let Some(ref sd) = storage {
                    sd.log_summary();
                }
                parts.ui.led.blink(2, 300, 200);
            }
            Err(e) => {
                error!("Cycle #{cycle} failed: {e:#}");
                parts.ui.led.blink(5, 80, 80);
            }
        }

        if cfg.deep_sleep_after_sync {
            info!("Entering deep sleep (unmounting SD & shutting down Wi-Fi so PMIC can auto-shutoff)...");
            drop(storage.take());
            drop(wifi.take());
            parts.ui.led.set_off();
            FreeRtos::delay_ms(200);
            unsafe {
                esp_idf_sys::esp_deep_sleep_start();
            }
        }

        info!(
            "Idle — press {} to run another Plaud sync cycle...",
            board::BOOT_BUTTON_LABEL
        );
        wait_for_boot_button(&parts.ui.boot_btn);
        cycle += 1;
    }
}

fn run_sync_cycle(
    cfg: &FirmwareConfig,
    sys_loop: &EspSystemEventLoop,
    nvs: &EspDefaultNvsPartition,
    modem: &mut Option<esp_idf_svc::hal::modem::Modem<'static>>,
    wifi: &mut Option<BlockingWifi<EspWifi<'static>>>,
    mut storage: Option<&mut SdStorage>,
) -> anyhow::Result<()> {
    // Phase A: BLE scan -> connect -> Handshake -> GetRecSessions -> smart OpenWifiReq -> NimBLE deinit
    let ble_outcome = ble::run_ble_phase(cfg.bind_token, cfg.target_serial, storage.as_deref())?;

    let mut plaud_found = true;
    let mut last_serial: Option<String> = cfg.target_serial.map(str::to_string);

    match ble_outcome {
        BlePhaseOutcome::DiscoveryOnly => return Ok(()),
        BlePhaseOutcome::NotFound => {
            plaud_found = false;
        }
        BlePhaseOutcome::AllSynced {
            serial,
            ble_sessions,
        } => {
            if serial.is_some() {
                last_serial = serial;
            }
            info!(
                "BLE phase complete: all {ble_sessions} recording(s) already in SD ledger (skipped Plaud Wi-Fi) | free_heap={} B",
                free_heap_bytes()
            );
        }
        BlePhaseOutcome::WifiTriggered(trigger) => {
            if trigger.serial.is_some() {
                last_serial = trigger.serial.clone();
            }
            info!(
                "BLE phase complete! serial={:?} proto={} wifi={} ble_sessions={} | free_heap={} B",
                trigger.serial,
                trigger.port_version,
                trigger.handshake.wifi_supported,
                trigger.ble_sessions.len(),
                free_heap_bytes()
            );

            // Phase B: Pull new recordings from Plaud Note's 2.4 GHz AP onto microSD.
            let wifi_driver = ensure_wifi(sys_loop, nvs, modem, wifi)?;
            let summary = wifi_transfer::run_plaud_wifi_transfer(
                wifi_driver,
                &trigger.wifi_ssid,
                &trigger.wifi_password,
                cfg.bind_token,
                trigger.serial.as_deref(),
                cfg.wifi_pull_limit,
                cfg.wifi_tx_power_qdbm,
                storage.as_deref_mut(),
            )?;

            info!(
                "Wi-Fi Fast Transfer summary: sn={} fw={} recordings={} skipped={} pulled={}",
                summary.device_sn,
                summary.device_version,
                summary.recordings_found,
                summary.skipped_existing,
                summary.pulled_reports.len()
            );
            for r in &summary.pulled_reports {
                if let Some(ref path) = r.saved_path {
                    info!(
                        "  Saved session {}: {} ({} B Ogg from {} raw B) in {} ms ({:.1} KB/s) | {}",
                        r.session_id,
                        path.display(),
                        r.ogg_bytes.unwrap_or(0),
                        r.received_bytes,
                        r.elapsed_ms,
                        r.throughput_kbps,
                        r.format_summary
                    );
                } else {
                    info!(
                        "  Verified session {}: {}/{} B in {} ms ({:.1} KB/s) | {}",
                        r.session_id,
                        r.received_bytes,
                        r.expected_bytes,
                        r.elapsed_ms,
                        r.throughput_kbps,
                        r.format_summary
                    );
                }
            }
        }
    }

    // Phase C: Upload any pending buffered `.ogg` recordings from microSD to Cloudflare Worker.
    // Runs even when Plaud wasn't nearby (e.g. pressing BOOT after returning home from travel).
    let mut upload_did_work = false;
    if let Some(sd) = storage.as_deref_mut() {
        let pending_count = sd.pending_uploads().len();
        if pending_count > 0 {
            if let (Some(home_ssid), Some(worker_url), Some(worker_token)) = (
                cfg.home_wifi_ssid,
                cfg.worker_upload_url,
                cfg.worker_upload_token,
            ) {
                let wifi_driver = ensure_wifi(sys_loop, nvs, modem, wifi)?;
                let home_pass = cfg.home_wifi_pass.unwrap_or("");
                let upload_summary = upload::upload_pending_recordings(
                    wifi_driver,
                    home_ssid,
                    home_pass,
                    worker_url,
                    worker_token,
                    last_serial.as_deref(),
                    cfg.wifi_tx_power_qdbm,
                    sd,
                )?;
                upload_did_work = upload_summary.uploaded > 0 || upload_summary.duplicates > 0;
            } else {
                info!(
                    "[Upload] {pending_count} recording(s) buffered on microSD; set HOME_WIFI_SSID, WORKER_UPLOAD_URL, and WORKER_UPLOAD_TOKEN in firmware/.env to enable cloud upload."
                );
            }
        }
    }

    if !plaud_found && !upload_did_work {
        bail!("No Plaud Note found nearby (make sure it is awake and not connected to your phone app)");
    }

    Ok(())
}

fn wait_for_boot_button(btn: &PinDriver<'_, Input>) {
    // Wait until button is released first, then wait for a press (active-low BOOT button).
    while btn.is_low() {
        FreeRtos::delay_ms(50);
    }
    loop {
        if btn.is_low() {
            FreeRtos::delay_ms(50);
            if btn.is_low() {
                while btn.is_low() {
                    FreeRtos::delay_ms(30);
                }
                return;
            }
        }
        FreeRtos::delay_ms(50);
    }
}
