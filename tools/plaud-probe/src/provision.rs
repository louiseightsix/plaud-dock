//! One-time offline key provisioning from the owner's Plaud account (`pld_ut` JWT).
//!
//! Fetches the static SN signature (`/device-app/device/sn-sign`) and user RSA-2048 keypair
//! (`/device-app/e2ee/gen_key`), handling regional `-302` redirects and Fernet-encrypted replies.

use std::path::Path;

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::{STANDARD as BASE64, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use hmac::{Hmac, Mac};
use reqwest::Client;
use serde_json::{json, Value};
use sha2::Sha256;

use crate::keys::save_key_bundle;

type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;
type HmacSha256 = Hmac<Sha256>;

/// Public Plaud app Fernet key for `X-Encrypt-Response: 1` envelopes.
const PLAUD_FERNET_KEY_B64: &str = "8rRmMCskL3NaUiGr-UsmEEeI8NKH-ZfeGbpRGqSLpuI=";

pub async fn run_provision(user_token: &str, serial: &str, out_dir: &Path) -> Result<()> {
    let token = user_token.trim().strip_prefix("Bearer ").unwrap_or(user_token.trim());
    let claims = decode_jwt_payload(token).context("decoding JWT claims from user token")?;

    let bind_token = claims
        .get("sub")
        .and_then(Value::as_str)
        .context("JWT missing 'sub' (user_id) claim")?
        .to_string();

    let mut host = host_from_claims(&claims);
    println!("User ID (bindToken): {bind_token}");
    println!("Initial API host:    {host}");

    let client = Client::new();

    // 1. Fetch static SN signature
    let (sn_json, new_host) =
        call_api(&client, &host, token, "/device-app/device/sn-sign", json!({ "sns": [serial] }))
            .await
            .context("calling /device-app/device/sn-sign")?;
    host = new_host;
    let sn_status = sn_json.get("status").and_then(Value::as_i64).unwrap_or(-1);
    if sn_status != 0 {
        bail!("sn-sign failed (status={sn_status}): {sn_json}");
    }
    let sig_b64 = sn_json
        .pointer(&format!("/data/signature/{serial}"))
        .and_then(Value::as_str)
        .context("sn-sign response missing signature for serial")?
        .to_string();
    println!("Fetched static SN signature ({} base64 chars).", sig_b64.len());

    // 2. Fetch RSA-2048 E2EE keypair
    let (key_json, new_host) =
        call_api(&client, &host, token, "/device-app/e2ee/gen_key", json!({}))
            .await
            .context("calling /device-app/e2ee/gen_key")?;
    host = new_host;
    let key_status = key_json.get("status").and_then(Value::as_i64).unwrap_or(-1);
    if key_status != 0 {
        bail!("gen_key failed (status={key_status}): {key_json}");
    }
    let priv_b64 = key_json
        .pointer("/data/private_key_base64")
        .and_then(Value::as_str)
        .context("gen_key missing private_key_base64")?;
    let pub_b64 = key_json
        .pointer("/data/public_key_base64")
        .and_then(Value::as_str)
        .context("gen_key missing public_key_base64")?;

    let priv_pem = String::from_utf8(BASE64.decode(priv_b64.trim())?)
        .context("private_key_base64 is not UTF-8 PEM")?;
    let pub_pem = String::from_utf8(BASE64.decode(pub_b64.trim())?)
        .context("public_key_base64 is not UTF-8 PEM")?;

    let saved = save_key_bundle(out_dir, serial, &bind_token, &host, &sig_b64, &priv_pem, &pub_pem)?;
    println!("Saved offline credentials to {}", saved.display());
    println!("Keep this folder private — it is gitignored and enables 100% offline sync.");
    Ok(())
}

async fn call_api(
    client: &Client,
    initial_host: &str,
    token: &str,
    path: &str,
    body: Value,
) -> Result<(Value, String)> {
    let mut current_host = initial_host.trim_end_matches('/').to_string();
    for _ in 0..2 {
        let url = format!("{current_host}{path}");
        let resp = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .header("app-platform", "web")
            .header("edit-from", "web")
            .header("X-Encrypt-Response", "1")
            .json(&body)
            .send()
            .await
            .with_context(|| format!("POST {url}"))?;

        let encrypted = resp
            .headers()
            .get("x-encrypt-response")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim() == "1");
        let raw_text = resp.text().await?;
        let json_text = if encrypted {
            let plain = fernet_decrypt(&raw_text)?;
            String::from_utf8(plain).context("Fernet plaintext is not UTF-8")?
        } else {
            raw_text
        };

        let val: Value = serde_json::from_str(&json_text)
            .with_context(|| format!("parsing JSON from {url}"))?;
        let status = val
            .get("status")
            .or_else(|| val.get("code"))
            .and_then(Value::as_i64);
        if status == Some(-302) {
            if let Some(next_api) = val.pointer("/data/domains/api").and_then(Value::as_str) {
                current_host = next_api.trim_end_matches('/').to_string();
                continue;
            }
        }
        return Ok((val, current_host));
    }
    bail!("too many region redirects (-302)")
}

fn decode_jwt_payload(jwt: &str) -> Result<Value> {
    let parts: Vec<&str> = jwt.split('.').collect();
    if parts.len() < 2 {
        bail!("token does not look like a JWT");
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(parts[1])
        .or_else(|_| URL_SAFE.decode(parts[1]))
        .context("decoding base64url JWT payload")?;
    Ok(serde_json::from_slice(&decoded)?)
}

fn host_from_claims(claims: &Value) -> String {
    match claims.get("region").and_then(Value::as_str) {
        Some("aws:ap-southeast-1") => "https://api-apse1.plaud.ai".into(),
        Some("aws:us-east-1") => "https://api-use1.plaud.ai".into(),
        Some("aws:eu-central-1") => "https://api-euc1.plaud.ai".into(),
        Some("aws:us-west-2") => "https://api-usw2.plaud.ai".into(),
        _ => "https://api.plaud.ai".into(),
    }
}

fn fernet_decrypt(token: &str) -> Result<Vec<u8>> {
    let key = URL_SAFE
        .decode(PLAUD_FERNET_KEY_B64)
        .context("decoding Fernet key")?;
    if key.len() != 32 {
        bail!("unexpected Fernet key length");
    }
    let raw = URL_SAFE
        .decode(token.trim())
        .or_else(|_| URL_SAFE_NO_PAD.decode(token.trim()))
        .context("decoding Fernet token base64url")?;
    if raw.len() < 73 || raw[0] != 0x80 {
        bail!("invalid Fernet token version/length ({} bytes)", raw.len());
    }
    let body = &raw[..raw.len() - 32];
    let mac_tag = &raw[raw.len() - 32..];

    let mut mac = <HmacSha256 as Mac>::new_from_slice(&key[0..16])?;
    mac.update(body);
    mac.verify_slice(mac_tag)
        .map_err(|_| anyhow::anyhow!("Fernet HMAC verification failed"))?;

    let iv = &raw[9..25];
    let ct = &raw[25..raw.len() - 32];
    let dec = Aes128CbcDec::new_from_slices(&key[16..32], iv)
        .map_err(|e| anyhow::anyhow!("AES-CBC init failed: {e}"))?;
    let plain = dec
        .decrypt_padded_vec_mut::<Pkcs7>(ct)
        .map_err(|e| anyhow::anyhow!("AES-CBC PKCS#7 decrypt failed: {e}"))?;
    Ok(plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fernet_key_decodes_to_32_bytes() {
        let key = URL_SAFE.decode(PLAUD_FERNET_KEY_B64).unwrap();
        assert_eq!(key.len(), 32);
    }
}
