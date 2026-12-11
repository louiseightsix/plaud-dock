//! `PLAUD.AI` E2EE recording file decryption and Ogg Opus container wrapping.
//!
//! Handles both:
//! - Original **Plaud Note (`888`)**: `segment_size = 80` (each 80-byte frame decrypted independently
//!   with ChaCha20 block counter `0`, yielding bare 20 ms mono Opus frames wrapped into Ogg Opus).
//! - **Plaud Note Pro (`881`)**: `segment_size = 0` (single ChaCha20 stream from header `counter`,
//!   decrypting directly to an Ogg Opus stream).

use chacha20::{
    cipher::{KeyIvInit, StreamCipher, StreamCipherSeek},
    ChaCha20,
};
#[cfg(feature = "rsa-crypto")]
use rsa::{Pkcs1v15Encrypt, RsaPrivateKey};

use crate::{ProtocolError, Result};

pub const PLAUD_FILE_MAGIC: &[u8; 8] = b"PLAUD.AI";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaudFileHeader {
    pub version: u16,
    pub header_size: u16,
    pub crc: u32,
    pub file_type: u16,
    pub channels: u16,
    pub encrypt_type: u16,
    pub duration_secs: u32,
    pub counter: u32,
    pub nonce: [u8; 12],
    pub segment_size: u32,
}

pub fn is_plaud_encrypted_file(data: &[u8]) -> bool {
    data.len() >= 512 && &data[0..8] == PLAUD_FILE_MAGIC
}

pub fn parse_plaud_header(data: &[u8]) -> Result<PlaudFileHeader> {
    if data.len() < 512 {
        return Err(ProtocolError::PacketTooShort {
            expected: 512,
            actual: data.len(),
        });
    }
    if &data[0..8] != PLAUD_FILE_MAGIC {
        return Err(ProtocolError::InvalidFrame("missing PLAUD.AI magic".into()));
    }
    let version = u16::from_le_bytes([data[8], data[9]]);
    let header_size = u16::from_le_bytes([data[10], data[11]]);
    if (header_size as usize) < 512 || (header_size as usize) > data.len() {
        return Err(ProtocolError::InvalidFrame(format!(
            "invalid header_size {header_size}"
        )));
    }
    let mut nonce = [0u8; 12];
    nonce.copy_from_slice(&data[132..144]);
    Ok(PlaudFileHeader {
        version,
        header_size,
        crc: u32::from_le_bytes([data[12], data[13], data[14], data[15]]),
        file_type: u16::from_le_bytes([data[48], data[49]]),
        channels: u16::from_le_bytes([data[50], data[51]]),
        encrypt_type: u16::from_le_bytes([data[52], data[53]]),
        duration_secs: u32::from_le_bytes([data[54], data[55], data[56], data[57]]),
        counter: u32::from_le_bytes([data[128], data[129], data[130], data[131]]),
        nonce,
        segment_size: u32::from_le_bytes([data[144], data[145], data[146], data[147]]),
    })
}

/// Decrypt a `PLAUD.AI` version-1 file into playable `.ogg` (Ogg Opus) bytes.
#[cfg(feature = "rsa-crypto")]
pub fn decrypt_plaud_file(data: &[u8], private_key: &RsaPrivateKey) -> Result<(PlaudFileHeader, Vec<u8>)> {
    let hdr = parse_plaud_header(data)?;
    if hdr.version != 1 {
        return Err(ProtocolError::Unsupported(format!(
            "PLAUD.AI file header version {} (only version 1 RSA is supported)",
            hdr.version
        )));
    }

    let mut content_key = private_key
        .decrypt(Pkcs1v15Encrypt, &data[256..512])
        .map_err(|e| ProtocolError::Crypto(format!("RSA decrypt of file content key failed: {e}")))?;
    if content_key.len() > 32 {
        content_key = content_key[content_key.len() - 32..].to_vec();
    }
    if content_key.len() != 32 {
        return Err(ProtocolError::Crypto(format!(
            "unexpected content key length {}",
            content_key.len()
        )));
    }
    let key: [u8; 32] = content_key.try_into().unwrap();
    let body = &data[hdr.header_size as usize..];
    let ogg = decrypt_body(body, &key, &hdr.nonce, hdr.counter, hdr.segment_size as usize)?;
    Ok((hdr, ogg))
}

/// Decrypt the body after the 512-byte `PLAUD.AI` header.
pub fn decrypt_body(
    body: &[u8],
    key: &[u8; 32],
    nonce: &[u8; 12],
    counter: u32,
    segment_size: usize,
) -> Result<Vec<u8>> {
    if segment_size == 0 {
        let mut out = body.to_vec();
        apply_chacha20(&mut out, key, nonce, counter);
        return Ok(out);
    }
    if segment_size > 4096 {
        return Err(ProtocolError::Unsupported(format!(
            "segment_size {segment_size} > 4096"
        )));
    }

    // Original Plaud Note (`segment_size = 80`): each segment decrypted independently at counter 0
    // (or header counter if counter == 0; note yl7.a in the official app passes 0 per segment).
    let mut clear = Vec::with_capacity(body.len());
    for chunk in body.chunks(segment_size) {
        let mut block = chunk.to_vec();
        apply_chacha20(&mut block, key, nonce, 0);
        clear.extend_from_slice(&block);
    }

    if clear.starts_with(b"OggS") {
        return Ok(clear);
    }
    if !opus_frames_look_valid(&clear, segment_size) {
        return Err(ProtocolError::Audio(
            "decrypted segments do not look like bare Opus frames (wrong key or layout)".into(),
        ));
    }
    Ok(wrap_bare_opus_in_ogg(&clear, segment_size, 16_000))
}

fn apply_chacha20(buf: &mut [u8], key: &[u8; 32], nonce: &[u8; 12], block_counter: u32) {
    let mut cipher = ChaCha20::new(key.into(), nonce.into());
    if block_counter != 0 {
        cipher.seek(u64::from(block_counter) * 64);
    }
    cipher.apply_keystream(buf);
}

/// Official Plaud app heuristic (`fem.a.o`): non-zero frames should start with Opus TOC byte
/// `0xB8` or `0xB9` (CELT wideband, 20 ms, mono), allowing fewer than 5 outliers.
pub fn opus_frames_look_valid(data: &[u8], frame_bytes: usize) -> bool {
    if frame_bytes == 0 || data.len() < frame_bytes {
        return false;
    }
    let mut non_zero = 0usize;
    let mut valid = 0usize;
    for frame in data.chunks_exact(frame_bytes) {
        if frame.iter().any(|&b| b != 0) {
            non_zero += 1;
            if frame[0] == 0xB8 || frame[0] == 0xB9 {
                valid += 1;
            }
        }
    }
    non_zero > 0 && non_zero.saturating_sub(valid) < 5
}

/// Wrap bare fixed-size mono 20 ms Opus frames into a standard Ogg Opus stream.
pub fn wrap_bare_opus_in_ogg(raw_frames: &[u8], frame_bytes: usize, input_sample_rate: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw_frames.len() + raw_frames.len() / 10 + 128);
    let mut writer = StreamingOggOpusWriter::new(&mut out, frame_bytes, input_sample_rate);
    let _ = writer.write_raw_bytes(raw_frames);
    let _ = writer.finish();
    out
}

/// Low-memory streaming Ogg Opus muxer for fixed-size bare 20 ms mono Opus frames.
///
/// Keeps RAM usage O(1) (~5 KB for 50 x 80-byte frames) so multi-megabyte recordings can be
/// muxed directly to microSD on ESP32 without buffering the full recording in heap.
pub struct StreamingOggOpusWriter<W: std::io::Write> {
    writer: W,
    frame_bytes: usize,
    input_sample_rate: u32,
    serial: u32,
    headers_written: bool,
    seq: u32,
    granule: u64,
    bytes_written: u64,
    frames_written: u64,
    partial_frame: Vec<u8>,
    pending_frames: Vec<u8>,
}

impl<W: std::io::Write> StreamingOggOpusWriter<W> {
    const FRAMES_PER_PAGE: usize = 50;
    const DEFAULT_SERIAL: u32 = 0x504C_4144; // "PLAD"

    pub fn new(writer: W, frame_bytes: usize, input_sample_rate: u32) -> Self {
        assert!(frame_bytes > 0, "frame_bytes must be > 0");
        Self {
            writer,
            frame_bytes,
            input_sample_rate,
            serial: Self::DEFAULT_SERIAL,
            headers_written: false,
            seq: 2,
            granule: 0,
            bytes_written: 0,
            frames_written: 0,
            partial_frame: Vec::with_capacity(frame_bytes),
            pending_frames: Vec::with_capacity((Self::FRAMES_PER_PAGE + 1) * frame_bytes),
        }
    }

    /// Total Ogg bytes emitted to the underlying writer so far.
    pub fn bytes_written(&self) -> u64 {
        self.bytes_written
    }

    /// Total complete Opus frames accepted so far.
    pub fn frames_written(&self) -> u64 {
        self.frames_written
    }

    fn write_headers_if_needed(&mut self) -> std::io::Result<()> {
        if self.headers_written {
            return Ok(());
        }
        let mut head = Vec::with_capacity(19);
        head.extend_from_slice(b"OpusHead");
        head.push(1); // version
        head.push(1); // mono
        head.extend_from_slice(&312u16.to_le_bytes()); // pre-skip
        head.extend_from_slice(&self.input_sample_rate.to_le_bytes());
        head.extend_from_slice(&0i16.to_le_bytes()); // output gain
        head.push(0); // channel mapping family

        let vendor = b"plaud-dock";
        let mut tags = Vec::with_capacity(8 + 4 + vendor.len() + 4);
        tags.extend_from_slice(b"OpusTags");
        tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
        tags.extend_from_slice(vendor);
        tags.extend_from_slice(&0u32.to_le_bytes());

        let p0 = ogg_page(self.serial, 0, 0, &[head.as_slice()], 0x02);
        let p1 = ogg_page(self.serial, 1, 0, &[tags.as_slice()], 0x00);
        self.writer.write_all(&p0)?;
        self.writer.write_all(&p1)?;
        self.bytes_written += (p0.len() + p1.len()) as u64;
        self.headers_written = true;
        Ok(())
    }

    /// Feed an arbitrary-length slice of raw bare Opus frame bytes.
    pub fn write_raw_bytes(&mut self, mut data: &[u8]) -> std::io::Result<()> {
        self.write_headers_if_needed()?;

        if !self.partial_frame.is_empty() {
            let need = self.frame_bytes - self.partial_frame.len();
            let take = need.min(data.len());
            self.partial_frame.extend_from_slice(&data[..take]);
            data = &data[take..];
            if self.partial_frame.len() == self.frame_bytes {
                self.pending_frames.extend_from_slice(&self.partial_frame);
                self.partial_frame.clear();
                self.frames_written += 1;
                self.flush_full_pages_keeping_tail()?;
            }
        }

        while data.len() >= self.frame_bytes {
            self.pending_frames
                .extend_from_slice(&data[..self.frame_bytes]);
            data = &data[self.frame_bytes..];
            self.frames_written += 1;
            self.flush_full_pages_keeping_tail()?;
        }

        if !data.is_empty() {
            self.partial_frame.extend_from_slice(data);
        }

        Ok(())
    }

    /// Flush full 50-frame pages whenever strictly MORE than 50 frames are buffered.
    /// Keeping at least 1..=50 frames buffered guarantees the final page gets the EOS flag (0x04)
    /// in `finish()`, even when the total frame count is an exact multiple of 50.
    fn flush_full_pages_keeping_tail(&mut self) -> std::io::Result<()> {
        let page_bytes = Self::FRAMES_PER_PAGE * self.frame_bytes;
        while self.pending_frames.len() > page_bytes {
            self.emit_page(Self::FRAMES_PER_PAGE, 0x00)?;
        }
        Ok(())
    }

    fn emit_page(&mut self, num_frames: usize, header_type: u8) -> std::io::Result<()> {
        let byte_len = num_frames * self.frame_bytes;
        let packets: Vec<&[u8]> = self.pending_frames[..byte_len]
            .chunks_exact(self.frame_bytes)
            .collect();
        self.granule += 960 * (num_frames as u64); // 20 ms @ 48 kHz per Opus frame
        let page = ogg_page(self.serial, self.seq, self.granule, &packets, header_type);
        self.seq += 1;
        self.writer.write_all(&page)?;
        self.bytes_written += page.len() as u64;
        self.pending_frames.drain(..byte_len);
        Ok(())
    }

    /// Flush remaining buffered frames with the Ogg EOS flag (`0x04`) and return the inner writer.
    /// Any trailing incomplete frame (< `frame_bytes`) is discarded, matching `chunks_exact`.
    pub fn finish(mut self) -> std::io::Result<(W, u64, u64)> {
        self.write_headers_if_needed()?;
        let remaining_frames = self.pending_frames.len() / self.frame_bytes;
        if remaining_frames > 0 {
            self.emit_page(remaining_frames, 0x04)?;
        }
        self.writer.flush()?;
        Ok((self.writer, self.bytes_written, self.frames_written))
    }
}

/// Verify that `data` is a complete Ogg stream with valid per-page CRC-32 and an EOS page.
pub fn is_complete_ogg(data: &[u8]) -> bool {
    if data.is_empty() {
        return false;
    }
    let mut i = 0usize;
    let mut last_header_type = 0u8;
    while i < data.len() {
        if i + 27 > data.len() || &data[i..i + 4] != b"OggS" {
            return false;
        }
        let segments = data[i + 26] as usize;
        if i + 27 + segments > data.len() {
            return false;
        }
        let body_len: usize = data[i + 27..i + 27 + segments]
            .iter()
            .map(|&b| b as usize)
            .sum();
        let page_len = 27 + segments + body_len;
        if i + page_len > data.len() {
            return false;
        }
        let stored_crc = u32::from_le_bytes([
            data[i + 22],
            data[i + 23],
            data[i + 24],
            data[i + 25],
        ]);
        let computed = ogg_crc32_with_zeroed_field(&data[i..i + page_len]);
        if computed != stored_crc {
            return false;
        }
        last_header_type = data[i + 5];
        i += page_len;
    }
    (last_header_type & 0x04) != 0
}

fn ogg_page(serial: u32, seq: u32, granule: u64, packets: &[&[u8]], header_type: u8) -> Vec<u8> {
    let mut lacing = Vec::new();
    for p in packets {
        lacing.resize(lacing.len() + p.len() / 255, 0xFF);
        lacing.push((p.len() % 255) as u8);
    }
    let body_len: usize = packets.iter().map(|p| p.len()).sum();
    let mut out = Vec::with_capacity(27 + lacing.len() + body_len);
    out.extend_from_slice(b"OggS");
    out.push(0); // stream structure version
    out.push(header_type);
    out.extend_from_slice(&granule.to_le_bytes());
    out.extend_from_slice(&serial.to_le_bytes());
    out.extend_from_slice(&seq.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // CRC placeholder
    out.push(lacing.len() as u8);
    out.extend_from_slice(&lacing);
    for p in packets {
        out.extend_from_slice(p);
    }
    let crc = ogg_crc32(&out);
    out[22..26].copy_from_slice(&crc.to_le_bytes());
    out
}

fn ogg_crc32(data: &[u8]) -> u32 {
    let mut crc = 0u32;
    for &b in data {
        crc ^= u32::from(b) << 24;
        for _ in 0..8 {
            crc = if (crc & 0x8000_0000) != 0 {
                (crc << 1) ^ 0x04C1_1DB7
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn ogg_crc32_with_zeroed_field(page: &[u8]) -> u32 {
    let mut crc = 0u32;
    for (idx, &raw_b) in page.iter().enumerate() {
        let b = if (22..26).contains(&idx) { 0 } else { raw_b };
        crc ^= u32::from(b) << 24;
        for _ in 0..8 {
            crc = if (crc & 0x8000_0000) != 0 {
                (crc << 1) ^ 0x04C1_1DB7
            } else {
                crc << 1
            };
        }
    }
    crc
}

#[cfg(test)]
mod streaming_tests {
    use super::*;

    #[test]
    fn streaming_ogg_writer_handles_unaligned_chunks_and_exact_page_multiples() {
        for frame_count in [1usize, 49, 50, 51, 100, 123] {
            let mut raw = Vec::with_capacity(frame_count * 80);
            for i in 0..frame_count {
                let mut frame = vec![(i % 251) as u8; 80];
                frame[0] = 0xB8;
                raw.extend_from_slice(&frame);
            }

            let expected = wrap_bare_opus_in_ogg(&raw, 80, 16_000);
            assert!(is_complete_ogg(&expected), "frame_count={frame_count}");

            let mut streamed = Vec::new();
            let mut writer = StreamingOggOpusWriter::new(&mut streamed, 80, 16_000);
            // Feed awkward 17-byte unaligned chunks to stress partial-frame reassembly.
            for chunk in raw.chunks(17) {
                writer.write_raw_bytes(chunk).unwrap();
            }
            let (_, bytes_written, frames_written) = writer.finish().unwrap();

            assert_eq!(frames_written as usize, frame_count);
            assert_eq!(bytes_written as usize, streamed.len());
            assert_eq!(streamed, expected, "mismatch for frame_count={frame_count}");
            assert!(is_complete_ogg(&streamed));
        }
    }
}

#[cfg(all(test, feature = "rsa-crypto"))]
mod tests {
    use super::*;
    use rand::rngs::OsRng;
    use rsa::RsaPublicKey;

    #[test]
    fn decrypts_original_note_segmented_opus_and_wraps_valid_ogg() {
        let mut rng = OsRng;
        let priv_key = RsaPrivateKey::new(&mut rng, 2048).unwrap();
        let pub_key = RsaPublicKey::from(&priv_key);

        let content_key = [0x99u8; 32];
        let nonce = [0x33u8; 12];
        let segment_size = 80usize;

        // Build 60 bare 80-byte Opus frames starting with TOC 0xB8
        let mut plain_frames = Vec::new();
        for f in 0..60u8 {
            let mut frame = vec![f; segment_size];
            frame[0] = 0xB8;
            plain_frames.extend_from_slice(&frame);
        }

        // Encrypt each 80-byte frame independently at counter 0
        let mut enc_body = Vec::with_capacity(plain_frames.len());
        for chunk in plain_frames.chunks(segment_size) {
            let mut block = chunk.to_vec();
            apply_chacha20(&mut block, &content_key, &nonce, 0);
            enc_body.extend_from_slice(&block);
        }

        let key_cipher = pub_key
            .encrypt(&mut rng, Pkcs1v15Encrypt, &content_key)
            .unwrap();
        assert_eq!(key_cipher.len(), 256);

        let mut plaud_file = vec![0u8; 512];
        plaud_file[0..8].copy_from_slice(PLAUD_FILE_MAGIC);
        plaud_file[8..10].copy_from_slice(&1u16.to_le_bytes()); // version 1
        plaud_file[10..12].copy_from_slice(&512u16.to_le_bytes()); // header_size
        plaud_file[54..58].copy_from_slice(&1u32.to_le_bytes()); // duration
        plaud_file[128..132].copy_from_slice(&0u32.to_le_bytes()); // counter
        plaud_file[132..144].copy_from_slice(&nonce);
        plaud_file[144..148].copy_from_slice(&(segment_size as u32).to_le_bytes());
        plaud_file[256..512].copy_from_slice(&key_cipher);
        plaud_file.extend_from_slice(&enc_body);

        let (hdr, ogg) = decrypt_plaud_file(&plaud_file, &priv_key).unwrap();
        assert_eq!(hdr.segment_size, 80);
        assert!(ogg.starts_with(b"OggS"));
        assert!(is_complete_ogg(&ogg));
    }
}
