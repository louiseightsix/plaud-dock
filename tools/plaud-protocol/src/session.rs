//! Protocol-20 RSA key exchange and AEAD session cipher shared across BLE and Wi-Fi Fast Transfer.

use std::collections::BTreeMap;

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce as AesNonce,
};
use chacha20poly1305::{ChaCha20Poly1305, Nonce as ChaChaNonce};
#[cfg(feature = "rsa-crypto")]
use rsa::{
    pkcs1::DecodeRsaPrivateKey, pkcs8::DecodePrivateKey, Pkcs1v15Encrypt, RsaPrivateKey,
};

use crate::{ble::cmd, ProtocolError, Result};

/// Supported session AEAD ciphers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionCipherKind {
    ChaCha20Poly1305,
    Aes256Gcm,
}

/// Raw session key material established during protocol-20 unlock and carried over into Wi-Fi Fast Transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionKeys {
    pub key: [u8; 32],
    pub nonce: [u8; 12],
    pub aad: [u8; 12],
    pub cipher: SessionCipherKind,
}

/// Stateful AEAD session cipher for both BLE and Wi-Fi WebSocket frames.
///
/// Each encrypted packet wraps `[seq u32 LE || plaintext]` with the session's fixed nonce & AAD.
#[derive(Debug, Clone)]
pub struct SessionCipher {
    keys: SessionKeys,
    tx_seq: u32,
    rx_seq: i64,
}

impl SessionCipher {
    /// Create a new BLE session cipher (`tx_seq` starts at `1`, so the first sealed packet uses `2`).
    pub fn new_ble(keys: SessionKeys) -> Self {
        Self {
            keys,
            tx_seq: 1,
            rx_seq: -1,
        }
    }

    /// Derive the Wi-Fi Fast Transfer session cipher from the active BLE session,
    /// mirroring `WifiAgentImpl.saveEncryptionKeys`:
    /// reuses `(key, nonce, aad)`, continues `tx_seq`, and resets `rx_seq` to `0`.
    pub fn into_wifi_session(&self) -> Self {
        Self {
            keys: self.keys.clone(),
            tx_seq: self.tx_seq,
            rx_seq: 0,
        }
    }

    pub fn keys(&self) -> &SessionKeys {
        &self.keys
    }

    pub fn tx_seq(&self) -> u32 {
        self.tx_seq
    }

    pub fn rx_seq(&self) -> i64 {
        self.rx_seq
    }

    /// Seal an outgoing BLE packet (pre-increments `tx_seq`: first packet uses `2`).
    pub fn seal_ble(&mut self, plaintext: &[u8]) -> Result<Vec<u8>> {
        self.tx_seq = self.tx_seq.wrapping_add(1);
        self.seal_with_seq(self.tx_seq, plaintext)
    }

    /// Seal an outgoing Wi-Fi WebSocket PDU (`WifiAgentImpl.encryptWifiMessage` uses post-increment
    /// from the saved BLE `tx_seq` — wait: BLE left `tx_seq` at the last used value or next value;
    /// note `OpenWifiReq` already incremented `tx_seq`, and `WifiAgentImpl` uses current then increments.
    /// Wait: in `z.M` (BLE), `tx_seq` is pre-incremented before each send, so after `OpenWifiReq`
    /// `z.M` equals the last BLE seq; `WifiAgentImpl` increments `tx_seq` for each WS message as well!).
    pub fn seal_wifi(&mut self, plaintext: &[u8]) -> Result<Vec<u8>> {
        self.tx_seq = self.tx_seq.wrapping_add(1);
        self.seal_with_seq(self.tx_seq, plaintext)
    }

    fn seal_with_seq(&self, seq: u32, plaintext: &[u8]) -> Result<Vec<u8>> {
        let mut framed = Vec::with_capacity(4 + plaintext.len());
        framed.extend_from_slice(&seq.to_le_bytes());
        framed.extend_from_slice(plaintext);

        let payload = Payload {
            msg: &framed,
            aad: &self.keys.aad,
        };
        let ct = match self.keys.cipher {
            SessionCipherKind::ChaCha20Poly1305 => {
                let cipher = ChaCha20Poly1305::new((&self.keys.key).into());
                cipher
                    .encrypt(ChaChaNonce::from_slice(&self.keys.nonce), payload)
                    .map_err(|_| ProtocolError::Crypto("ChaCha20-Poly1305 encrypt failed".into()))?
            }
            SessionCipherKind::Aes256Gcm => {
                let cipher = Aes256Gcm::new((&self.keys.key).into());
                cipher
                    .encrypt(AesNonce::from_slice(&self.keys.nonce), payload)
                    .map_err(|_| ProtocolError::Crypto("AES-256-GCM encrypt failed".into()))?
            }
        };
        Ok(ct)
    }

    /// Open an incoming encrypted BLE or Wi-Fi packet, verifying strict monotonic `rx_seq`.
    pub fn open(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>> {
        let plain = decrypt_aead(&self.keys, ciphertext)?;
        if plain.len() < 4 {
            return Err(ProtocolError::PacketTooShort {
                expected: 4,
                actual: plain.len(),
            });
        }
        let seq = u32::from_le_bytes([plain[0], plain[1], plain[2], plain[3]]);
        if i64::from(seq) <= self.rx_seq {
            return Err(ProtocolError::ReplaySequence {
                received: seq,
                last: self.rx_seq,
            });
        }
        self.rx_seq = i64::from(seq);
        Ok(plain[4..].to_vec())
    }
}

fn decrypt_aead(keys: &SessionKeys, ciphertext: &[u8]) -> Result<Vec<u8>> {
    let payload = Payload {
        msg: ciphertext,
        aad: &keys.aad,
    };
    match keys.cipher {
        SessionCipherKind::ChaCha20Poly1305 => {
            let cipher = ChaCha20Poly1305::new((&keys.key).into());
            cipher
                .decrypt(ChaChaNonce::from_slice(&keys.nonce), payload)
                .map_err(|_| ProtocolError::Crypto("ChaCha20-Poly1305 decrypt failed".into()))
        }
        SessionCipherKind::Aes256Gcm => {
            let cipher = Aes256Gcm::new((&keys.key).into());
            cipher
                .decrypt(AesNonce::from_slice(&keys.nonce), payload)
                .map_err(|_| ProtocolError::Crypto("AES-256-GCM decrypt failed".into()))
        }
    }
}

/// Parse an RSA private key from PKCS#8 or PKCS#1 PEM text.
#[cfg(feature = "rsa-crypto")]
pub fn parse_rsa_private_key_pem(pem: &str) -> Result<RsaPrivateKey> {
    RsaPrivateKey::from_pkcs8_pem(pem)
        .or_else(|_| RsaPrivateKey::from_pkcs1_pem(pem))
        .map_err(|e| ProtocolError::Crypto(format!("invalid RSA private key PEM: {e}")))
}

/// Reassembler for device-to-app `0xFE12` RSA-2048 session secret chunks.
#[derive(Debug, Default)]
pub struct Fe12Collector {
    total: Option<u8>,
    parts: BTreeMap<u8, Vec<u8>>,
}

impl Fe12Collector {
    pub fn new() -> Self {
        Self::default()
    }

    /// Push one incoming `0xFE12` packet. Returns `Ok(Some(256_byte_blob))` once complete.
    pub fn push(&mut self, pkt: &[u8]) -> Result<Option<Vec<u8>>> {
        if pkt.len() < 5 {
            return Err(ProtocolError::PacketTooShort {
                expected: 5,
                actual: pkt.len(),
            });
        }
        let op = u16::from_le_bytes([pkt[0], pkt[1]]);
        if op != cmd::FE12_KEY_EXCHANGE {
            return Err(ProtocolError::InvalidFrame(format!(
                "expected 0xFE12 packet, got 0x{op:04X}"
            )));
        }
        let total = pkt[2];
        let index = pkt[3];
        if total == 0 || index >= total {
            return Err(ProtocolError::InvalidFrame(format!(
                "invalid 0xFE12 chunk index {index}/{total}"
            )));
        }
        if let Some(prev) = self.total {
            if prev != total {
                return Err(ProtocolError::InvalidFrame(format!(
                    "inconsistent 0xFE12 total: {prev} vs {total}"
                )));
            }
        } else {
            self.total = Some(total);
        }
        self.parts.insert(index, pkt[4..].to_vec());

        if self.parts.len() == total as usize {
            let mut blob = Vec::with_capacity(256);
            for i in 0..total {
                if let Some(part) = self.parts.get(&i) {
                    blob.extend_from_slice(part);
                }
            }
            Ok(Some(blob))
        } else {
            Ok(None)
        }
    }
}

/// Decrypt the 256-byte `0xFE12` session secret using the user's RSA-2048 private key,
/// verify the embedded `"PLAUD.AI"` check ciphertext, and return a ready BLE `SessionCipher`.
#[cfg(feature = "rsa-crypto")]
pub fn unlock_protocol20_secret(
    rsa_ciphertext: &[u8],
    private_key: &RsaPrivateKey,
) -> Result<SessionCipher> {
    let plain = private_key
        .decrypt(Pkcs1v15Encrypt, rsa_ciphertext)
        .map_err(|e| ProtocolError::Crypto(format!("RSA decrypt of session secret failed: {e}")))?;

    if plain.len() < 56 {
        return Err(ProtocolError::PacketTooShort {
            expected: 56,
            actual: plain.len(),
        });
    }

    let mut key = [0u8; 32];
    let mut nonce = [0u8; 12];
    let mut aad = [0u8; 12];
    key.copy_from_slice(&plain[0..32]);
    nonce.copy_from_slice(&plain[32..44]);
    aad.copy_from_slice(&plain[44..56]);

    let keys = SessionKeys {
        key,
        nonce,
        aad,
        cipher: SessionCipherKind::ChaCha20Poly1305,
    };

    let tail = &plain[56..];
    if tail.len() >= 16 {
        let check = decrypt_aead(&keys, tail)?;
        if check != b"PLAUD.AI" {
            return Err(ProtocolError::Crypto(format!(
                "session verification check mismatch: got {:?}",
                String::from_utf8_lossy(&check)
            )));
        }
    }

    Ok(SessionCipher::new_ble(keys))
}

#[cfg(all(test, feature = "rsa-crypto"))]
mod tests {
    use super::*;
    use rand::rngs::OsRng;
    use rsa::RsaPublicKey;

    #[test]
    fn rsa_unlock_and_ble_wifi_aead_roundtrip() {
        let mut rng = OsRng;
        let priv_key = RsaPrivateKey::new(&mut rng, 2048).unwrap();
        let pub_key = RsaPublicKey::from(&priv_key);

        let key = [0x42u8; 32];
        let nonce = [0x11u8; 12];
        let aad = [0x22u8; 12];
        let chacha = ChaCha20Poly1305::new((&key).into());
        let verify_ct = chacha
            .encrypt(
                ChaChaNonce::from_slice(&nonce),
                Payload {
                    msg: b"PLAUD.AI",
                    aad: &aad,
                },
            )
            .unwrap();

        let mut secret_plain = Vec::new();
        secret_plain.extend_from_slice(&key);
        secret_plain.extend_from_slice(&nonce);
        secret_plain.extend_from_slice(&aad);
        secret_plain.extend_from_slice(&verify_ct);

        let rsa_ct = pub_key
            .encrypt(&mut rng, Pkcs1v15Encrypt, &secret_plain)
            .unwrap();

        // Split into 0xFE12 chunks and reassemble
        let chunks = crate::ble::build_fe_chunks(cmd::FE12_KEY_EXCHANGE, &rsa_ct).unwrap();
        let mut collector = Fe12Collector::new();
        let mut assembled = None;
        for c in chunks {
            assembled = collector.push(&c).unwrap();
        }
        let blob = assembled.expect("should reassemble");
        let mut host = unlock_protocol20_secret(&blob, &priv_key).unwrap();
        let mut dev = SessionCipher::new_ble(host.keys().clone());

        // Host -> Device
        let ct = host.seal_ble(b"\x01\x0a\x00").unwrap();
        assert_eq!(host.tx_seq(), 2);
        let pt = dev.open(&ct).unwrap();
        assert_eq!(pt, b"\x01\x0a\x00");

        // Replay must fail
        assert!(matches!(
            dev.open(&ct),
            Err(ProtocolError::ReplaySequence { .. })
        ));

        // Carry session over into Wi-Fi Fast Transfer
        let mut wifi_host = host.into_wifi_session();
        assert_eq!(wifi_host.tx_seq(), 2);
        assert_eq!(wifi_host.rx_seq(), 0);
        let ws_ct = wifi_host.seal_wifi(b"hello-wifi").unwrap();
        assert_eq!(wifi_host.tx_seq(), 3);
        let mut wifi_dev = SessionCipher::new_ble(wifi_host.keys().clone());
        assert_eq!(wifi_dev.open(&ws_ct).unwrap(), b"hello-wifi");
    }
}
