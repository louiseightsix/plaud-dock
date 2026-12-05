//! plaud-dock ESP32-C3 SuperMini firmware — Stage 1 autonomous BLE + Wi-Fi Fast Transfer test.
//!
//! Hardware assumptions for ESP32-C3 SuperMini:
//! - Onboard blue status LED: GPIO8 (active-low)
//! - Onboard BOOT button: GPIO9 (active-low, internal pull-up) — press to re-run sync cycle.

mod ble;
mod config;
mod wifi_transfer;

use esp_idf_svc::eventloop::EspSystemEventLoop;
use esp_idf_svc::hal::delay::FreeRtos;
use esp_idf_svc::hal::gpio::{Input, Output, PinDriver, Pull};
use esp_idf_svc::hal::peripherals::Peripherals;
use esp_idf_svc::nvs::EspDefaultNvsPartition;
use esp_idf_svc::sys as esp_idf_sys;
use esp_idf_svc::wifi::{BlockingWifi, EspWifi};
use log::{error, info};

use crate::config::FirmwareConfig;

fn blink_led(led: &mut PinDriver<'_, Output>, times: usize, on_ms: u32, off_ms: u32) {
    for _ in 0..times {
        let _ = led.set_low(); // active-low LED ON on ESP32-C3 SuperMini
        FreeRtos::delay_ms(on_ms);
        let _ = led.set_high(); // LED OFF
        FreeRtos::delay_ms(off_ms);
    }
}

fn free_heap_bytes() -> u32 {
    unsafe { esp_idf_sys::esp_get_free_heap_size() }
}

fn main() -> anyhow::Result<()> {
    esp_idf_svc::sys::link_patches();
    esp_idf_svc::log::EspLogger::initialize_default();

    // Give USB Serial/JTAG a brief moment so `espflash monitor` catches startup logs cleanly.
    FreeRtos::delay_ms(1500);

    let cfg = FirmwareConfig::from_env();
    info!("========================================");
    info!("  plaud-dock firmware (ESP32-C3)");
    info!("========================================");
    info!(
        "Config: bind_token={} target_serial={:?} pull_limit={} wifi_tx_power={:.2}dBm",
        if cfg.bind_token.is_empty() {
            "<empty: scan-only>"
        } else {
            "<configured>"
        },
        cfg.target_serial,
        cfg.wifi_pull_limit,
        f32::from(cfg.wifi_tx_power_qdbm) * 0.25
    );
    info!("Initial free heap: {} bytes", free_heap_bytes());

    let peripherals = Peripherals::take()?;
    let sys_loop = EspSystemEventLoop::take()?;
    let nvs = EspDefaultNvsPartition::take()?;

    // ESP32-C3 SuperMini onboard blue LED (GPIO8, active-low) and BOOT button (GPIO9, active-low).
    let mut led = PinDriver::output(peripherals.pins.gpio8)?;
    let _ = led.set_high();
    let boot_btn = PinDriver::input(peripherals.pins.gpio9, Pull::Up)?;

    blink_led(&mut led, 2, 120, 120);

    let mut modem = Some(peripherals.modem);
    let mut wifi: Option<BlockingWifi<EspWifi<'static>>> = None;

    let mut cycle = 1u32;
    loop {
        info!("--- Sync cycle #{cycle} (free_heap={} B) ---", free_heap_bytes());
        let _ = led.set_low(); // LED ON while active

        let cycle_result = run_sync_cycle(&cfg, &sys_loop, &nvs, &mut modem, &mut wifi);
        let _ = led.set_high(); // LED OFF

        match cycle_result {
            Ok(()) => {
                info!("Cycle #{cycle} finished cleanly (free_heap={} B).", free_heap_bytes());
                blink_led(&mut led, 2, 300, 200);
            }
            Err(e) => {
                error!("Cycle #{cycle} failed: {e:#}");
                blink_led(&mut led, 5, 80, 80);
            }
        }

        info!("Idle — press BOOT button (GPIO9) to run another Plaud sync cycle...");
        wait_for_boot_button(&boot_btn);
        cycle += 1;
    }
}

fn run_sync_cycle(
    cfg: &FirmwareConfig,
    sys_loop: &EspSystemEventLoop,
    nvs: &EspDefaultNvsPartition,
    modem: &mut Option<esp_idf_svc::hal::modem::Modem<'static>>,
    wifi: &mut Option<BlockingWifi<EspWifi<'static>>>,
) -> anyhow::Result<()> {
    // Phase A: BLE scan -> connect -> Handshake -> GetRecSessions -> OpenWifiReq -> NimBLE deinit
    let Some(trigger) = ble::run_ble_phase(cfg.bind_token, cfg.target_serial)? else {
        return Ok(());
    };

    info!(
        "BLE phase complete! serial={:?} proto={} wifi={} ble_sessions={} | free_heap={} B",
        trigger.serial,
        trigger.port_version,
        trigger.handshake.wifi_supported,
        trigger.ble_sessions.len(),
        free_heap_bytes()
    );

    // Phase B: Initialize Wi-Fi lazily (after BLE is stopped!) and run Wi-Fi Fast Transfer.
    if wifi.is_none() {
        let m = modem
            .take()
            .ok_or_else(|| anyhow::anyhow!("Wi-Fi modem already consumed"))?;
        let esp_wifi = EspWifi::new(m, sys_loop.clone(), Some(nvs.clone()))?;
        *wifi = Some(BlockingWifi::wrap(esp_wifi, sys_loop.clone())?);
    }

    let wifi_driver = wifi.as_mut().expect("wifi initialized");
    let summary = wifi_transfer::run_plaud_wifi_transfer(
        wifi_driver,
        &trigger.wifi_ssid,
        &trigger.wifi_password,
        cfg.bind_token,
        cfg.wifi_pull_limit,
        cfg.wifi_tx_power_qdbm,
    )?;

    info!(
        "Wi-Fi Fast Transfer summary: sn={} fw={} recordings={} pulled={}",
        summary.device_sn,
        summary.device_version,
        summary.recordings_found,
        summary.pulled_reports.len()
    );
    for r in &summary.pulled_reports {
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

    Ok(())
}

fn wait_for_boot_button(btn: &PinDriver<'_, Input>) {
    // Wait until button is released first, then wait for a press (active-low on GPIO9).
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
