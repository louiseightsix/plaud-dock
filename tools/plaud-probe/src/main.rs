mod ble_client;
mod keys;
mod provision;
mod wifi_server;

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use plaud_protocol::{
    advert::{fallback_wifi_password, fallback_wifi_ssid},
    audio::{decrypt_plaud_file, is_complete_ogg, is_plaud_encrypted_file, wrap_bare_opus_in_ogg},
    PLAUD_WIFI_WS_PORT,
};

use crate::ble_client::{scan_plaud, PlaudBleSession};
use crate::keys::KeyBundle;

#[derive(Parser)]
#[command(
    name = "plaud-probe",
    about = "Phase 1 host CLI for testing Plaud Note BLE & Wi-Fi Fast Transfer"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Scan nearby BLE devices for a Plaud Note and parse its manufacturer data.
    Scan {
        /// Scan duration in seconds.
        #[arg(long, default_value_t = 8)]
        timeout: u64,
    },
    /// One-time cloud fetch of offline credentials (sn_signature + RSA keypair + bindToken).
    Provision {
        /// Your Plaud user JWT (`pld_ut` cookie from web.plaud.ai).
        #[arg(long)]
        user_token: String,
        /// Full device serial from `plaud-probe scan` (e.g., 18 hex chars starting with 888).
        #[arg(long)]
        serial: String,
        /// Directory to save offline credentials (gitignored).
        #[arg(long, default_value = "plaud-keys")]
        out: PathBuf,
    },
    /// Connect over BLE, unlock, handshake, and list recordings on the Plaud Note.
    List {
        /// Directory containing offline credentials from `provision`.
        #[arg(long)]
        keys: Option<PathBuf>,
        /// Override bind token (Plaud user_id).
        #[arg(long)]
        token: Option<String>,
        /// Target serial number (optional if only one Plaud is nearby).
        #[arg(long)]
        serial: Option<String>,
        /// Override initial protocol version.
        #[arg(long)]
        port_version: Option<u16>,
        /// Print raw hex packets.
        #[arg(long)]
        debug: bool,
    },
    /// Pull recording(s) over BLE and decrypt/wrap to playable `.ogg` (never deletes from device).
    PullBle {
        #[arg(long)]
        keys: Option<PathBuf>,
        #[arg(long)]
        token: Option<String>,
        #[arg(long)]
        serial: Option<String>,
        #[arg(long)]
        port_version: Option<u16>,
        /// Specific session_id to pull (defaults to pulling up to --limit recordings).
        #[arg(long)]
        session: Option<u32>,
        /// Maximum number of recordings to pull (defaults to 1 for safe testing).
        #[arg(long, default_value_t = 1)]
        limit: usize,
        /// Output directory (gitignored).
        #[arg(long, default_value = "plaud-out")]
        out: PathBuf,
        /// Re-download recordings even if `plaud_<session_id>.ogg` already exists in `--out`.
        #[arg(long)]
        force: bool,
        #[arg(long)]
        debug: bool,
    },
    /// Trigger OpenWifiReq (cmd 10) over BLE, print hotspot SSID/pass, and serve WebSocket :8081.
    PullWifi {
        #[arg(long)]
        keys: Option<PathBuf>,
        #[arg(long)]
        token: Option<String>,
        #[arg(long)]
        serial: Option<String>,
        #[arg(long)]
        port_version: Option<u16>,
        /// Specific session_id to pull.
        #[arg(long)]
        session: Option<u32>,
        /// Maximum number of recordings to pull.
        #[arg(long, default_value_t = 1)]
        limit: usize,
        /// Only list files over Wi-Fi without downloading.
        #[arg(long)]
        list_only: bool,
        /// WebSocket server port (Plaud expects 8081).
        #[arg(long, default_value_t = PLAUD_WIFI_WS_PORT)]
        port: u16,
        /// Output directory (gitignored).
        #[arg(long, default_value = "plaud-out")]
        out: PathBuf,
        /// Re-download recordings even if `plaud_<session_id>.ogg` already exists in `--out`.
        #[arg(long)]
        force: bool,
        #[arg(long)]
        debug: bool,
    },
    /// Decrypt a saved `.plaud` file offline into a playable `.ogg` file.
    Decrypt {
        #[arg(long)]
        keys: PathBuf,
        /// Path to `.plaud` file.
        input: PathBuf,
        /// Optional output `.ogg` path.
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();

    match cli.command {
        Commands::Scan { timeout } => {
            println!("Scanning for Plaud devices for {timeout}s...");
            let devices = scan_plaud(timeout).await?;
            if devices.is_empty() {
                println!("No Plaud devices found.");
                return Ok(());
            }
            for d in devices {
                println!("Found: {}  [{}]  rssi={:?}", d.name, d.id, d.rssi);
                if let Some(adv) = &d.advert {
                    println!(
                        "  model={}  serial={}  protocol_version={:?}  encrypted={}",
                        adv.model,
                        adv.serial,
                        adv.protocol_version,
                        adv.is_encrypted()
                    );
                } else {
                    println!("  (could not parse Plaud serial from manufacturer data)");
                }
                for (cid, bytes) in &d.raw_mfr {
                    println!("  mfr[0x{cid:04X}] = {}", hex::encode(bytes));
                }
            }
        }

        Commands::Provision {
            user_token,
            serial,
            out,
        } => {
            provision::run_provision(&user_token, &serial, &out).await?;
        }

        Commands::List {
            keys,
            token,
            serial,
            port_version,
            debug,
        } => {
            let bundle = load_optional_bundle(keys.as_deref())?;
            let bind_token = resolve_bind_token(token.as_deref(), bundle.as_ref())?;
            let mut ble = PlaudBleSession::connect_and_handshake(
                serial.as_deref(),
                &bind_token,
                bundle.as_ref(),
                port_version,
                debug,
            )
            .await?;
            let sessions = ble.list_sessions().await?;
            println!("{} recording(s) on device:", sessions.len());
            for s in &sessions {
                println!(
                    "  session_id={}  size={} bytes  scene={}  tz={}",
                    s.session_id, s.size, s.scene, s.timezone
                );
            }
            ble.disconnect().await;
        }

        Commands::PullBle {
            keys,
            token,
            serial,
            port_version,
            session,
            limit,
            out,
            force,
            debug,
        } => {
            let bundle = load_optional_bundle(keys.as_deref())?;
            let bind_token = resolve_bind_token(token.as_deref(), bundle.as_ref())?;
            let skip_sessions = if force {
                HashSet::new()
            } else {
                existing_synced_sessions(&out)
            };
            let mut ble = PlaudBleSession::connect_and_handshake(
                serial.as_deref(),
                &bind_token,
                bundle.as_ref(),
                port_version,
                debug,
            )
            .await?;

            let all = ble.list_sessions().await?;
            let mut targets: Vec<_> = all
                .into_iter()
                .filter(|s| session.is_none_or(|id| s.session_id == id))
                .filter(|s| {
                    if skip_sessions.contains(&s.session_id) {
                        println!("  Skipping already-synced session {}", s.session_id);
                        false
                    } else {
                        true
                    }
                })
                .collect();
            targets.truncate(limit);

            fs::create_dir_all(&out)?;
            let ogg_audio = ble.handshake.as_ref().is_some_and(|h| h.ogg_audio);
            for rec in &targets {
                let raw = ble.pull_recording_ble(rec).await?;
                save_and_decrypt_recording(&out, rec.session_id, &raw, ogg_audio, bundle.as_ref())?;
            }
            ble.disconnect().await;
        }

        Commands::PullWifi {
            keys,
            token,
            serial,
            port_version,
            session,
            limit,
            list_only,
            port,
            out,
            force,
            debug,
        } => {
            let bundle = load_optional_bundle(keys.as_deref())?;
            let bind_token = resolve_bind_token(token.as_deref(), bundle.as_ref())?;
            let skip_sessions = if force {
                HashSet::new()
            } else {
                existing_synced_sessions(&out)
            };
            let mut ble = PlaudBleSession::connect_and_handshake(
                serial.as_deref(),
                &bind_token,
                bundle.as_ref(),
                port_version,
                debug,
            )
            .await?;

            let ogg_audio = ble.handshake.as_ref().is_some_and(|h| h.ogg_audio);
            let dev_serial = ble.serial.clone().unwrap_or_default();
            let (wifi_rsp, wifi_cipher) = ble.open_wifi().await?;
            if wifi_rsp.status != 0 {
                ble.disconnect().await;
                bail!(
                    "OpenWifiReq failed: status={} ({})",
                    wifi_rsp.status,
                    wifi_rsp.status_message()
                );
            }

            let ssid = wifi_rsp
                .ssid
                .unwrap_or_else(|| fallback_wifi_ssid(&dev_serial));
            let pass = wifi_rsp
                .password
                .unwrap_or_else(|| fallback_wifi_password(&dev_serial));

            println!();
            println!("============================================================");
            println!("Plaud Wi-Fi Fast Transfer hotspot is OPEN!");
            println!("  SSID:     {ssid}");
            println!("  Password: {pass}");
            println!("Now join this Wi-Fi network on your Mac (and Option-click");
            println!("the Wi-Fi menu bar icon to note whether it is 2.4 GHz or 5 GHz!).");
            println!("============================================================");
            println!();

            ble.disconnect().await;

            let pulled = wifi_server::run_wifi_fast_transfer_server(
                wifi_server::WifiServerConfig {
                    port,
                    bind_token: &bind_token,
                    filter_session: session,
                    skip_sessions: &skip_sessions,
                    limit: Some(limit),
                    list_only,
                    debug,
                },
                wifi_cipher,
            )
            .await?;

            if !pulled.is_empty() {
                fs::create_dir_all(&out)?;
                for item in pulled {
                    save_and_decrypt_recording(
                        &out,
                        item.session.session_id,
                        &item.raw_bytes,
                        ogg_audio,
                        bundle.as_ref(),
                    )?;
                }
            }
        }

        Commands::Decrypt { keys, input, out } => {
            let bundle = KeyBundle::load(&keys)?;
            let raw = fs::read(&input).with_context(|| format!("reading {}", input.display()))?;
            let (hdr, ogg) = decrypt_plaud_file(&raw, &bundle.rsa_private_key)?;
            let dst = out.unwrap_or_else(|| input.with_extension("ogg"));
            fs::write(&dst, &ogg)?;
            println!(
                "Decrypted {} -> {} (segment_size={}, duration={}s, valid_ogg={})",
                input.display(),
                dst.display(),
                hdr.segment_size,
                hdr.duration_secs,
                is_complete_ogg(&ogg)
            );
        }
    }

    Ok(())
}

fn existing_synced_sessions(out_dir: &Path) -> HashSet<u32> {
    let mut synced = HashSet::new();
    let Ok(entries) = fs::read_dir(out_dir) else {
        return synced;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if let Some(stem) = name_str
            .strip_prefix("plaud_")
            .and_then(|s| s.strip_suffix(".ogg"))
        {
            if let Ok(sid) = stem.parse::<u32>() {
                synced.insert(sid);
            }
        }
    }
    synced
}

fn load_optional_bundle(dir: Option<&Path>) -> Result<Option<KeyBundle>> {
    match dir {
        Some(p) => Ok(Some(KeyBundle::load(p)?)),
        None => Ok(None),
    }
}

fn resolve_bind_token(override_tok: Option<&str>, bundle: Option<&KeyBundle>) -> Result<String> {
    if let Some(t) = override_tok {
        if !t.is_empty() {
            return Ok(t.to_string());
        }
    }
    if let Some(b) = bundle {
        if !b.bind_token.is_empty() {
            return Ok(b.bind_token.clone());
        }
    }
    bail!("bind token required: pass --token <user_id> or provide --keys <dir> with meta.json")
}

fn save_and_decrypt_recording(
    out_dir: &Path,
    session_id: u32,
    raw: &[u8],
    ogg_audio: bool,
    bundle: Option<&KeyBundle>,
) -> Result<()> {
    let base = out_dir.join(format!("plaud_{session_id}"));
    if is_plaud_encrypted_file(raw) {
        let plaud_path = base.with_extension("plaud");
        fs::write(&plaud_path, raw)?;
        if let Some(b) = bundle {
            let (hdr, ogg) = decrypt_plaud_file(raw, &b.rsa_private_key)?;
            let ogg_path = base.with_extension("ogg");
            fs::write(&ogg_path, &ogg)?;
            println!(
                "  Saved {} and decrypted {} (segment_size={}, valid_ogg={})",
                plaud_path.display(),
                ogg_path.display(),
                hdr.segment_size,
                is_complete_ogg(&ogg)
            );
        } else {
            println!(
                "  Saved encrypted {} (pass --keys to decrypt)",
                plaud_path.display()
            );
        }
    } else if ogg_audio || raw.starts_with(b"OggS") {
        let ogg_path = base.with_extension("ogg");
        fs::write(&ogg_path, raw)?;
        println!(
            "  Saved {} (valid_ogg={})",
            ogg_path.display(),
            is_complete_ogg(raw)
        );
    } else {
        let ogg = wrap_bare_opus_in_ogg(raw, 80, 16_000);
        let ogg_path = base.with_extension("ogg");
        fs::write(&ogg_path, &ogg)?;
        println!(
            "  Wrapped bare Opus frames -> {} (valid_ogg={})",
            ogg_path.display(),
            is_complete_ogg(&ogg)
        );
    }
    Ok(())
}
