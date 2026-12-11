//! Lightweight pure-TypeScript Ogg Opus container parser.
//! Extracts OpusHead parameters and exact recording duration directly from `.ogg` bytes
//! without external dependencies (works in Cloudflare Workers and Node).

export interface OggOpusInfo {
  valid: boolean;
  channels?: number;
  preSkip?: number;
  inputSampleRate?: number;
  pageCount: number;
  lastGranulePosition?: number;
  durationSec?: number;
}

const OGGS_MAGIC = [0x4f, 0x67, 0x67, 0x53] as const; // "OggS"
const OPUS_HEAD = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64] as const; // "OpusHead"
const OPUS_SAMPLE_RATE = 48_000;

function matchesBytes(buf: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (offset + expected.length > buf.byteLength) return false;
  for (let i = 0; i < expected.length; i++) {
    if (buf[offset + i] !== expected[i]) return false;
  }
  return true;
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8);
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] ?? 0) |
      ((buf[offset + 1] ?? 0) << 8) |
      ((buf[offset + 2] ?? 0) << 16) |
      ((buf[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

/**
 * Parse Ogg page headers and optional OpusHead packet to determine container validity
 * and accurate playback duration (`(lastGranulePosition - preSkip) / 48000`).
 */
export function inspectOggOpus(bytes: Uint8Array): OggOpusInfo {
  if (bytes.byteLength < 27 || !matchesBytes(bytes, 0, OGGS_MAGIC)) {
    return { valid: false, pageCount: 0 };
  }

  let offset = 0;
  let pageCount = 0;
  let channels: number | undefined;
  let preSkip: number | undefined;
  let inputSampleRate: number | undefined;
  let lastGranulePosition: number | undefined;
  let sawOpusHead = false;

  while (offset + 27 <= bytes.byteLength) {
    if (!matchesBytes(bytes, offset, OGGS_MAGIC)) {
      break;
    }

    const version = bytes[offset + 4] ?? 255;
    if (version !== 0) {
      break;
    }

    // Granule position is a 64-bit signed LE integer; 0xFFFFFFFFFFFFFFFF means "no packets finish on this page".
    const granuleLo = readU32LE(bytes, offset + 6);
    const granuleHi = readU32LE(bytes, offset + 10);
    const isUnsetGranule = granuleLo === 0xffffffff && granuleHi === 0xffffffff;
    if (!isUnsetGranule) {
      const granule = granuleHi * 0x1_0000_0000 + granuleLo;
      if (Number.isSafeInteger(granule) && granule >= 0) {
        lastGranulePosition = granule;
      }
    }

    const pageSegments = bytes[offset + 26] ?? 0;
    const segTableStart = offset + 27;
    const bodyStart = segTableStart + pageSegments;
    if (bodyStart > bytes.byteLength) {
      break;
    }

    let bodyLength = 0;
    for (let i = 0; i < pageSegments; i++) {
      bodyLength += bytes[segTableStart + i] ?? 0;
    }

    const nextOffset = bodyStart + bodyLength;
    if (nextOffset > bytes.byteLength) {
      break;
    }

    // Inspect first page for OpusHead identification header (RFC 7845 Section 5.1)
    if (pageCount === 0 && bodyLength >= 19 && matchesBytes(bytes, bodyStart, OPUS_HEAD)) {
      sawOpusHead = true;
      channels = bytes[bodyStart + 9];
      preSkip = readU16LE(bytes, bodyStart + 10);
      inputSampleRate = readU32LE(bytes, bodyStart + 12);
    }

    pageCount += 1;
    offset = nextOffset;
  }

  let durationSec: number | undefined;
  if (sawOpusHead && lastGranulePosition !== undefined) {
    const netSamples = Math.max(0, lastGranulePosition - (preSkip ?? 0));
    if (netSamples > 0) {
      durationSec = Math.round((netSamples / OPUS_SAMPLE_RATE) * 100) / 100;
    }
  }

  return {
    valid: pageCount > 0,
    channels,
    preSkip,
    inputSampleRate,
    pageCount,
    lastGranulePosition,
    durationSec,
  };
}
