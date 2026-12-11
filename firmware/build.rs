use std::fs;
use std::path::Path;

const ENV_KEYS: &[&str] = &[
    "PLAUD_BIND_TOKEN",
    "PLAUD_TARGET_SERIAL",
    "PLAUD_WIFI_PULL_LIMIT",
    "WIFI_TX_POWER_QDBM",
    "HOME_WIFI_SSID",
    "HOME_WIFI_PASS",
    "WORKER_UPLOAD_URL",
    "WORKER_UPLOAD_TOKEN",
    "DEEP_SLEEP_AFTER_SYNC",
];

fn main() {
    embuild::espidf::sysenv::output();

    println!("cargo:rustc-check-cfg=cfg(board_esp32)");
    println!("cargo:rustc-check-cfg=cfg(board_esp32c3)");
    let target = std::env::var("TARGET").unwrap_or_default();
    match target.as_str() {
        "xtensa-esp32-espidf" => println!("cargo:rustc-cfg=board_esp32"),
        "riscv32imc-esp-espidf" => println!("cargo:rustc-cfg=board_esp32c3"),
        other => panic!(
            "Unsupported firmware target '{other}' (expected xtensa-esp32-espidf or riscv32imc-esp-espidf)"
        ),
    }

    println!("cargo:rerun-if-changed=.env");
    let mut loaded = std::collections::BTreeMap::new();

    if let Ok(contents) = fs::read_to_string(Path::new(".env")) {
        for raw_line in contents.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                let key = k.trim();
                let mut val = v.trim();
                if (val.starts_with('"') && val.ends_with('"'))
                    || (val.starts_with('\'') && val.ends_with('\''))
                {
                    if val.len() >= 2 {
                        val = &val[1..val.len() - 1];
                    }
                }
                loaded.insert(key.to_string(), val.to_string());
            }
        }
    }

    for &key in ENV_KEYS {
        println!("cargo:rerun-if-env-changed={key}");
        let value = std::env::var(key)
            .ok()
            .or_else(|| loaded.get(key).cloned())
            .unwrap_or_default();
        println!("cargo:rustc-env={key}={value}");
    }
}
