//! Lightweight pure-TypeScript Ogg Opus container parser.
//! Extracts OpusHead parameters and exact recording duration directly from `.ogg` bytes
//! or via small R2 head/tail byte-range reads so multi-hour recordings never need to be
//! buffered into Cloudflare Worker memory.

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
const R2_FULL_INSPECT_LIMIT_BYTES = 262_144; // 256 KB
const R2_HEAD_INSPECT_BYTES = 4_096;
const R2_TAIL_INSPECT_BYTES = 65_536; // > max RFC 3533 Ogg page size (65,307 B)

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

function readGranulePosition(buf: Uint8Array, pageOffset: number): number | undefined {
  // Granule position is a 64-bit signed LE integer; 0xFFFFFFFFFFFFFFFF means "no packets finish on this page".
  const granuleLo = readU32LE(buf, pageOffset + 6);
  const granuleHi = readU32LE(buf, pageOffset + 10);
  if (granuleLo === 0xffffffff && granuleHi === 0xffffffff) {
    return undefined;
  }
  const granule = granuleHi * 0x1_0000_0000 + granuleLo;
  return Number.isSafeInteger(granule) && granule >= 0 ? granule : undefined;
}

/** Compute standard Ogg CRC-32 (polynomial 0x04C11DB7) over `page` with header bytes 22..25 zeroed. */
export function computeOggPageCrc32(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.byteLength; i++) {
    const byte = i >= 22 && i < 26 ? 0 : (page[i] ?? 0);
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000_0000) !== 0 ? ((crc << 1) ^ 0x04c1_1db7) >>> 0 : (crc << 1) >>> 0;
    }
  }
  return crc >>> 0;
}

function computeDurationSec(lastGranulePosition?: number, preSkip?: number): number | undefined {
  if (lastGranulePosition === undefined) return undefined;
  const netSamples = Math.max(0, lastGranulePosition - (preSkip ?? 0));
  if (netSamples <= 0) return undefined;
  return Math.round((netSamples / OPUS_SAMPLE_RATE) * 100) / 100;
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

    const granule = readGranulePosition(bytes, offset);
    if (granule !== undefined) {
      lastGranulePosition = granule;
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

  const durationSec = sawOpusHead ? computeDurationSec(lastGranulePosition, preSkip) : undefined;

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

/**
 * Extract OpusHead metadata from the opening bytes and exact `lastGranulePosition` / `durationSec`
 * from a trailing byte slice using CRC-32 page sync verification.
 */
export function inspectOggOpusHeadAndTail(headBytes: Uint8Array, tailBytes: Uint8Array): OggOpusInfo {
  const headInfo = inspectOggOpus(headBytes);
  if (!headInfo.valid) {
    return { valid: false, pageCount: 0 };
  }

  let lastGranulePosition = headInfo.lastGranulePosition;
  let tailPagesFound = 0;
  let pos = 0;

  while (pos + 27 <= tailBytes.byteLength) {
    if (!matchesBytes(tailBytes, pos, OGGS_MAGIC) || (tailBytes[pos + 4] ?? 255) !== 0) {
      pos += 1;
      continue;
    }

    const pageSegments = tailBytes[pos + 26] ?? 0;
    const bodyStart = pos + 27 + pageSegments;
    if (bodyStart > tailBytes.byteLength) {
      pos += 1;
      continue;
    }

    let bodyLength = 0;
    for (let i = 0; i < pageSegments; i++) {
      bodyLength += tailBytes[pos + 27 + i] ?? 0;
    }
    const pageEnd = bodyStart + bodyLength;
    if (pageEnd > tailBytes.byteLength) {
      pos += 1;
      continue;
    }

    const storedCrc = readU32LE(tailBytes, pos + 22);
    const pageSlice = tailBytes.subarray(pos, pageEnd);
    if (computeOggPageCrc32(pageSlice) !== storedCrc) {
      pos += 1;
      continue;
    }

    const granule = readGranulePosition(tailBytes, pos);
    if (granule !== undefined) {
      lastGranulePosition = granule;
    }
    tailPagesFound += 1;
    pos = pageEnd;
  }

  const sawOpusHead = headInfo.channels !== undefined && headInfo.preSkip !== undefined;
  const durationSec = sawOpusHead
    ? computeDurationSec(lastGranulePosition, headInfo.preSkip)
    : undefined;

  return {
    valid: true,
    channels: headInfo.channels,
    preSkip: headInfo.preSkip,
    inputSampleRate: headInfo.inputSampleRate,
    pageCount: Math.max(headInfo.pageCount, tailPagesFound),
    lastGranulePosition,
    durationSec,
  };
}

/**
 * Inspect an R2 Ogg Opus object in O(1) memory (~68 KB max) using head + suffix byte-range reads.
 */
export async function inspectOggOpusFromR2(
  bucket: R2Bucket,
  key: string,
  totalSize: number,
): Promise<OggOpusInfo> {
  if (totalSize <= 0) {
    return { valid: false, pageCount: 0 };
  }

  if (totalSize <= R2_FULL_INSPECT_LIMIT_BYTES) {
    const obj = await bucket.get(key);
    if (!obj) return { valid: false, pageCount: 0 };
    return inspectOggOpus(new Uint8Array(await obj.arrayBuffer()));
  }

  const headLen = Math.min(totalSize, R2_HEAD_INSPECT_BYTES);
  const tailLen = Math.min(totalSize, R2_TAIL_INSPECT_BYTES);
  const [headObj, tailObj] = await Promise.all([
    bucket.get(key, { range: new Headers({ Range: `bytes=0-${headLen - 1}` }) }),
    bucket.get(key, { range: new Headers({ Range: `bytes=-${tailLen}` }) }),
  ]);

  if (!headObj || !tailObj) {
    return { valid: false, pageCount: 0 };
  }

  const [headBuf, tailBuf] = await Promise.all([headObj.arrayBuffer(), tailObj.arrayBuffer()]);
  return inspectOggOpusHeadAndTail(new Uint8Array(headBuf), new Uint8Array(tailBuf));
}
