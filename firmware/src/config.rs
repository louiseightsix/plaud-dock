//! Compile-time local configuration loaded from `firmware/.env` (gitignored) via `build.rs`.

#[derive(Debug, Clone)]
pub struct FirmwareConfig {
    pub bind_token: &'static str,
    pub target_serial: Option<&'static str>,
    /// `None` = pull all new recordings; `Some(0)` = list only; `Some(n)` = cap at `n` per cycle.
    pub wifi_pull_limit: Option<usize>,
    pub wifi_tx_power_qdbm: i8,
    pub home_wifi_ssid: Option<&'static str>,
    pub home_wifi_pass: Option<&'static str>,
    pub worker_upload_url: Option<&'static str>,
    pub worker_upload_token: Option<&'static str>,
    /// When `true`, enter ESP32 deep sleep immediately after completing one sync cycle so
    /// the Option A+ power-bank PMIC can auto-shutoff to 0 µA once Plaud finishes charging.
    pub deep_sleep_after_sync: bool,
}

impl FirmwareConfig {
    pub fn cloud_upload_configured(&self) -> bool {
        self.home_wifi_ssid.is_some()
            && self.worker_upload_url.is_some()
            && self.worker_upload_token.is_some()
    }
}

fn non_empty(s: &'static str) -> Option<&'static str> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

impl FirmwareConfig {
    pub fn from_env() -> Self {
        let wifi_pull_limit = option_env!("PLAUD_WIFI_PULL_LIMIT").and_then(|raw| {
            let s = raw.trim();
            if s.is_empty() || s.eq_ignore_ascii_case("all") {
                None
            } else {
                s.parse::<usize>().ok()
            }
        });

        // Default TX power is board-specific (8.5 dBm on ESP32-C3 SuperMini, 19.5 dBm on ESP32 DevKit).
        let wifi_tx_power_qdbm = option_env!("WIFI_TX_POWER_QDBM")
            .and_then(|s| s.trim().parse::<i8>().ok())
            .unwrap_or(crate::board::DEFAULT_WIFI_TX_POWER_QDBM)
            .clamp(8, 78);

        let deep_sleep_after_sync = option_env!("DEEP_SLEEP_AFTER_SYNC")
            .map(|s| {
                let v = s.trim();
                v == "1" || v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("yes")
            })
            .unwrap_or(false);

        Self {
            bind_token: option_env!("PLAUD_BIND_TOKEN").unwrap_or("").trim(),
            target_serial: non_empty(option_env!("PLAUD_TARGET_SERIAL").unwrap_or("")),
            wifi_pull_limit,
            wifi_tx_power_qdbm,
            home_wifi_ssid: non_empty(option_env!("HOME_WIFI_SSID").unwrap_or("")),
            home_wifi_pass: non_empty(option_env!("HOME_WIFI_PASS").unwrap_or("")),
            worker_upload_url: non_empty(option_env!("WORKER_UPLOAD_URL").unwrap_or("")),
            worker_upload_token: non_empty(option_env!("WORKER_UPLOAD_TOKEN").unwrap_or("")),
            deep_sleep_after_sync,
        }
    }
}
