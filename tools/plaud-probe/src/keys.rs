//! Local offline key bundle loader/saver (NEVER commit key files to git).

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use plaud_protocol::session::parse_rsa_private_key_pem;
use rsa::RsaPrivateKey;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfflineMeta {
    pub bind_token: String,
    pub serial: String,
    #[serde(default)]
    pub api_host: Option<String>,
}

/// Loaded offline credentials for talking to a protocol-20 Plaud Note with zero cloud access.
pub struct KeyBundle {
    pub bind_token: String,
    pub serial: Option<String>,
    pub sn_signatures: HashMap<String, Vec<u8>>,
    pub rsa_public_pem: String,
    pub rsa_private_key: RsaPrivateKey,
}

impl KeyBundle {
    pub fn load(dir: &Path) -> Result<Self> {
        let meta_path = dir.join("meta.json");
        let meta: Option<OfflineMeta> = if meta_path.exists() {
            let txt = fs::read_to_string(&meta_path)
                .with_context(|| format!("reading {}", meta_path.display()))?;
            Some(serde_json::from_str(&txt).context("parsing meta.json")?)
        } else {
            None
        };

        let sig_path = dir.join("sn_signature.json");
        let sig_txt = fs::read_to_string(&sig_path)
            .with_context(|| format!("reading {}", sig_path.display()))?;
        let raw_sigs: HashMap<String, String> =
            serde_json::from_str(&sig_txt).context("parsing sn_signature.json")?;
        let mut sn_signatures = HashMap::new();
        for (sn, b64) in raw_sigs {
            let bytes = BASE64
                .decode(b64.trim())
                .with_context(|| format!("decoding base64 signature for {sn}"))?;
            sn_signatures.insert(sn, bytes);
        }

        let priv_pem = fs::read_to_string(dir.join("user_rsa_private.pem"))
            .context("reading user_rsa_private.pem")?;
        let pub_pem = fs::read_to_string(dir.join("user_rsa_public.pem"))
            .context("reading user_rsa_public.pem")?;
        let rsa_private_key = parse_rsa_private_key_pem(&priv_pem)?;

        let bind_token = meta
            .as_ref()
            .map(|m| m.bind_token.clone())
            .unwrap_or_default();
        let serial = meta.map(|m| m.serial);

        Ok(Self {
            bind_token,
            serial,
            sn_signatures,
            rsa_public_pem: pub_pem,
            rsa_private_key,
        })
    }

    pub fn signature_for(&self, serial: Option<&str>) -> Result<&[u8]> {
        if let Some(sn) = serial {
            if let Some(sig) = self.sn_signatures.get(sn) {
                return Ok(sig.as_slice());
            }
        }
        if let Some(sn) = self.serial.as_deref() {
            if let Some(sig) = self.sn_signatures.get(sn) {
                return Ok(sig.as_slice());
            }
        }
        self.sn_signatures
            .values()
            .next()
            .map(|v| v.as_slice())
            .context("no SN signature found in sn_signature.json")
    }
}

pub fn save_key_bundle(
    dir: &Path,
    serial: &str,
    bind_token: &str,
    api_host: &str,
    sn_signature_b64: &str,
    priv_pem: &str,
    pub_pem: &str,
) -> Result<PathBuf> {
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;

    let mut sigs: HashMap<String, String> = HashMap::new();
    let sig_path = dir.join("sn_signature.json");
    if sig_path.exists() {
        if let Ok(existing) = fs::read_to_string(&sig_path) {
            if let Ok(parsed) = serde_json::from_str::<HashMap<String, String>>(&existing) {
                sigs = parsed;
            }
        }
    }
    sigs.insert(serial.to_string(), sn_signature_b64.to_string());
    fs::write(&sig_path, serde_json::to_string_pretty(&sigs)?)?;

    let meta = OfflineMeta {
        bind_token: bind_token.to_string(),
        serial: serial.to_string(),
        api_host: Some(api_host.to_string()),
    };
    fs::write(dir.join("meta.json"), serde_json::to_string_pretty(&meta)?)?;
    fs::write(dir.join("user_rsa_private.pem"), priv_pem)?;
    fs::write(dir.join("user_rsa_public.pem"), pub_pem)?;

    Ok(dir.to_path_buf())
}
