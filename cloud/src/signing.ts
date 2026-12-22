//! HMAC-SHA256 URL signing for private R2 recording access + constant-time token checks.

const encoder = new TextEncoder();

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function verifyBearerToken(authHeader: string | null, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return false;
  return timingSafeEqual(encoder.encode(match[1].trim()), encoder.encode(expectedToken));
}

function signingMessage(r2Key: string, expUnixSec: number): Uint8Array {
  return encoder.encode(`${r2Key}\n${expUnixSec}`);
}

/** Generate a time-limited signed download URL pointing to `GET /recordings/<r2Key>`. */
export async function buildSignedRecordingUrl(
  baseUrl: string,
  r2Key: string,
  secret: string,
  ttlSeconds: number,
  nowUnixSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const exp = nowUnixSec + Math.max(60, ttlSeconds);
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, signingMessage(r2Key, exp));
  const sig = bytesToHex(new Uint8Array(sigBuf));

  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const encodedKey = r2Key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `${trimmedBase}/recordings/${encodedKey}?exp=${exp}&sig=${sig}`;
}

/** Verify `?exp=<unix>&sig=<hex>` on an incoming `GET /recordings/<r2Key>` request. */
export async function verifySignedRecordingRequest(
  r2Key: string,
  expParam: string | null,
  sigParam: string | null,
  secret: string,
  nowUnixSec: number = Math.floor(Date.now() / 1000),
): Promise<{ valid: boolean; reason?: string }> {
  if (!expParam || !sigParam) {
    return { valid: false, reason: "missing exp or sig" };
  }
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp <= 0) {
    return { valid: false, reason: "invalid exp" };
  }
  if (nowUnixSec > exp) {
    return { valid: false, reason: "link expired" };
  }
  const sigBytes = hexToBytes(sigParam);
  if (!sigBytes || sigBytes.length !== 32) {
    return { valid: false, reason: "malformed sig" };
  }
  const key = await importHmacKey(secret);
  const expectedBuf = await crypto.subtle.sign("HMAC", key, signingMessage(r2Key, exp));
  const ok = timingSafeEqual(sigBytes, new Uint8Array(expectedBuf));
  return ok ? { valid: true } : { valid: false, reason: "invalid signature" };
}

function forwardSigningMessage(
  transcriptJsonKey: string,
  section: string,
  targetId: string,
  expUnixSec: number,
): Uint8Array {
  return encoder.encode(`forward-v1\n${transcriptJsonKey}\n${section}\n${targetId}\n${expUnixSec}`);
}

export interface SignedForwardUrlParams {
  baseUrl: string;
  transcriptJsonKey: string;
  section: string;
  targetId: string;
  secret: string;
  ttlSeconds: number;
  badgeWidth?: number;
  nowUnixSec?: number;
}

/** Generate a time-limited signed URL pointing to `GET /forward-badge.png`. */
export async function buildSignedForwardUrl(params: SignedForwardUrlParams): Promise<string> {
  const nowUnixSec = params.nowUnixSec ?? Math.floor(Date.now() / 1000);
  const exp = nowUnixSec + Math.max(60, params.ttlSeconds);
  const key = await importHmacKey(params.secret);
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    forwardSigningMessage(params.transcriptJsonKey, params.section, params.targetId, exp),
  );
  const sig = bytesToHex(new Uint8Array(sigBuf));

  const trimmedBase = params.baseUrl.replace(/\/+$/, "");
  const query = new URLSearchParams({
    key: params.transcriptJsonKey,
    section: params.section,
    target: params.targetId,
    exp: String(exp),
    sig,
  });
  if (params.badgeWidth !== undefined) {
    query.set("w", String(Math.round(params.badgeWidth)));
  }
  return `${trimmedBase}/forward-badge.png?${query.toString()}`;
}

export type ForwardVerificationResult =
  | { valid: true }
  | {
      valid: false;
      reason: "missing params" | "invalid exp" | "malformed sig" | "invalid signature" | "link expired";
    };

/** Verify an incoming `GET /forward-badge.png` request. Checks HMAC before expiry. */
export async function verifySignedForwardRequest(
  transcriptJsonKey: string | null,
  section: string | null,
  targetId: string | null,
  expParam: string | null,
  sigParam: string | null,
  secret: string,
  nowUnixSec: number = Math.floor(Date.now() / 1000),
): Promise<ForwardVerificationResult> {
  if (!transcriptJsonKey || !section || !targetId || !expParam || !sigParam) {
    return { valid: false, reason: "missing params" };
  }
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp <= 0) {
    return { valid: false, reason: "invalid exp" };
  }
  const sigBytes = hexToBytes(sigParam);
  if (!sigBytes || sigBytes.length !== 32) {
    return { valid: false, reason: "malformed sig" };
  }
  const key = await importHmacKey(secret);
  const expectedBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    forwardSigningMessage(transcriptJsonKey, section, targetId, exp),
  );
  if (!timingSafeEqual(sigBytes, new Uint8Array(expectedBuf))) {
    return { valid: false, reason: "invalid signature" };
  }
  if (nowUnixSec > exp) {
    return { valid: false, reason: "link expired" };
  }
  return { valid: true };
}
