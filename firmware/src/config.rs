//! Compile-time local configuration loaded from `firmware/.env` (gitignored) via `build.rs`.

#[derive(Debug, Clone)]
pub struct FirmwareConfig {
    pub bind_token: &'static str,
    pub target_serial: Option<&'static str>,
    pub wifi_pull_limit: usize,
    pub wifi_tx_power_qdbm: i8,
    #[allow(dead_code)]
    pub home_wifi_ssid: Option<&'static str>,
    #[allow(dead_code)]
    pub home_wifi_pass: Option<&'static str>,
    #[allow(dead_code)]
    pub worker_upload_url: Option<&'static str>,
    #[allow(dead_code)]
    pub worker_upload_token: Option<&'static str>,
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
        let wifi_pull_limit = option_env!("PLAUD_WIFI_PULL_LIMIT")
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(1);

        // ESP32-C3 SuperMini ceramic antenna often works most reliably at ~8.5 dBm (34 * 0.25 dBm).
        let wifi_tx_power_qdbm = option_env!("WIFI_TX_POWER_QDBM")
            .and_then(|s| s.trim().parse::<i8>().ok())
            .unwrap_or(34)
            .clamp(8, 78);

        Self {
            bind_token: option_env!("PLAUD_BIND_TOKEN").unwrap_or("").trim(),
            target_serial: non_empty(option_env!("PLAUD_TARGET_SERIAL").unwrap_or("")),
            wifi_pull_limit,
            wifi_tx_power_qdbm,
            home_wifi_ssid: non_empty(option_env!("HOME_WIFI_SSID").unwrap_or("")),
            home_wifi_pass: non_empty(option_env!("HOME_WIFI_PASS").unwrap_or("")),
            worker_upload_url: non_empty(option_env!("WORKER_UPLOAD_URL").unwrap_or("")),
            worker_upload_token: non_empty(option_env!("WORKER_UPLOAD_TOKEN").unwrap_or("")),
        }
    }
}
