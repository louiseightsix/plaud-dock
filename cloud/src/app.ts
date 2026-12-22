//! Core HTTP router (separated from `cloudflare:workers` WorkflowEntrypoint for easy unit testing).

import { renderBadgePng } from "./badge";
import {
  buildSubjectFromSections,
  parseForwardTargets,
  resolveEmailProvider,
  sendPlainTextEmail,
} from "./email";
import { transcriptKeysForRecording } from "./pipeline";
import {
  buildSignedRecordingUrl,
  verifyBearerToken,
  verifySignedForwardRequest,
  verifySignedRecordingRequest,
} from "./signing";
import type { SmtpDialer } from "./smtp";
import { resolveSttProvider } from "./transcribe";
import type { Env, TranscribeJobParams, TranscriptionResult } from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function sanitizeSegment(input: string, fallback: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

function resolveRecordedAtIso(rawHeader: string | null, sessionId: string): string {
  if (rawHeader) {
    const parsedMs = Date.parse(rawHeader);
    if (Number.isFinite(parsedMs)) {
      return new Date(parsedMs).toISOString();
    }
  }
  const sessionUnix = Number(sessionId);
  if (Number.isFinite(sessionUnix) && sessionUnix > 1_000_000_000 && sessionUnix < 4_102_444_800) {
    return new Date(sessionUnix * 1000).toISOString();
  }
  return new Date().toISOString();
}

function parsePositiveDuration(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function decodeR2KeyPath(encodedKey: string): string | null {
  if (!encodedKey) return null;
  const segments = encodedKey.split("/");
  const decoded: string[] = [];
  for (const seg of segments) {
    if (!seg) return null;
    let value: string;
    try {
      value = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (!value || value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
      return null;
    }
    decoded.push(value);
  }
  return decoded.join("/");
}

function isWorkflowAlreadyExistsError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /already exists|duplicate.*id/i.test(msg);
}

function resolveByteRange(
  range: R2Range,
  totalSize: number,
): { start: number; end: number; length: number } | null {
  if (totalSize <= 0) return null;
  if ("suffix" in range && typeof range.suffix === "number") {
    const length = Math.min(totalSize, Math.max(0, range.suffix));
    if (length === 0) return null;
    const start = totalSize - length;
    return { start, end: totalSize - 1, length };
  }
  const offset = "offset" in range && typeof range.offset === "number" ? range.offset : 0;
  if (offset < 0 || offset >= totalSize) return null;
  const maxAvailable = totalSize - offset;
  const requestedLen =
    "length" in range && typeof range.length === "number" ? range.length : maxAvailable;
  const length = Math.min(maxAvailable, Math.max(0, requestedLen));
  if (length === 0) return null;
  return { start: offset, end: offset + length - 1, length };
}

function parseRangeHeaderFallback(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number; length: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return "unsatisfiable";
  if (totalSize <= 0) return "unsatisfiable";

  if (!startStr && endStr) {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return "unsatisfiable";
    const length = Math.min(totalSize, suffix);
    return { start: totalSize - length, end: totalSize - 1, length };
  }

  const start = Number(startStr);
  if (!Number.isInteger(start) || start < 0 || start >= totalSize) return "unsatisfiable";
  const end = endStr ? Math.min(totalSize - 1, Number(endStr)) : totalSize - 1;
  if (!Number.isInteger(end) || end < start) return "unsatisfiable";
  return { start, end, length: end - start + 1 };
}

async function findRecordingBySessionId(
  env: Env,
  sessionId: string,
): Promise<R2Object | null> {
  // Fast path: derive date prefix from Unix-timestamp session IDs.
  const sessionUnix = Number(sessionId);
  if (Number.isFinite(sessionUnix) && sessionUnix > 1_000_000_000 && sessionUnix < 4_102_444_800) {
    const datePrefix = new Date(sessionUnix * 1000).toISOString().slice(0, 10);
    for (const ext of ["ogg", "mp3", "wav"]) {
      const candidate = `recordings/${datePrefix}/plaud_${sessionId}.${ext}`;
      const head = await env.RECORDINGS.head(candidate);
      if (head) return head;
    }
  }

  // Fallback scan across recordings/ for non-timestamp session IDs or custom recordedAt dates.
  const suffixPattern = `/plaud_${sessionId}.`;
  let cursor: string | undefined;
  do {
    const listed = await env.RECORDINGS.list({ prefix: "recordings/", cursor, limit: 1000 });
    for (const obj of listed.objects) {
      if (obj.key.includes(suffixPattern)) {
        return obj;
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return null;
}

export interface HandleRequestOptions {
  smtpDialer?: SmtpDialer;
  ctx?: Pick<ExecutionContext, "waitUntil">;
}

export async function handleRequest(
  request: Request,
  env: Env,
  options?: HandleRequestOptions,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({
      ok: true,
      service: "plaud-dock-worker",
      sttProvider: resolveSttProvider(env),
      emailProvider: resolveEmailProvider(env),
      emailEnabled: (env.EMAIL_ENABLED ?? "true").trim().toLowerCase() !== "false",
    });
  }

  if (request.method === "GET" && url.pathname === "/forward-badge.png") {
    return handleForwardBadge(url, env, options);
  }

  if (request.method === "POST" && url.pathname === "/upload") {
    return handleUpload(request, url, env);
  }

  if (request.method === "GET" && url.pathname === "/recordings") {
    return handleListRecordings(request, url, env);
  }

  if (request.method === "GET" && url.pathname.startsWith("/status/")) {
    return handleSessionStatus(request, url, env);
  }

  if (request.method === "POST" && url.pathname.startsWith("/reprocess/")) {
    return handleReprocess(request, url, env);
  }

  if (
    (request.method === "GET" || request.method === "HEAD") &&
    url.pathname.startsWith("/recordings/")
  ) {
    return handlePrivateDownload(request, url, env);
  }

  return jsonResponse({ error: "not_found" }, 404);
}

async function handleUpload(request: Request, url: URL, env: Env): Promise<Response> {
  if (!verifyBearerToken(request.headers.get("Authorization"), env.INGEST_API_TOKEN)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  if (!request.body || request.headers.get("Content-Length") === "0") {
    return jsonResponse({ error: "empty_body" }, 400);
  }

  const nowUnix = String(Math.floor(Date.now() / 1000));
  const rawSessionId =
    request.headers.get("X-Plaud-Session-Id") ?? url.searchParams.get("session_id") ?? nowUnix;
  const sessionId = sanitizeSegment(rawSessionId, nowUnix);

  const deviceSerial = sanitizeSegment(
    request.headers.get("X-Plaud-Serial") ?? url.searchParams.get("serial") ?? "plaud-note",
    "plaud-note",
  );

  const recordedAtIso = resolveRecordedAtIso(
    request.headers.get("X-Plaud-Recorded-At"),
    sessionId,
  );

  const datePrefix = recordedAtIso.slice(0, 10); // YYYY-MM-DD (guaranteed safe ISO date)
  const contentType = request.headers.get("Content-Type") || "audio/ogg";
  const ext = contentType.includes("mpeg")
    ? "mp3"
    : contentType.includes("wav")
      ? "wav"
      : "ogg";
  const r2Key = `recordings/${datePrefix}/plaud_${sessionId}.${ext}`;
  const force = url.searchParams.get("force") === "1";

  // Deduplicate repeated uploads from the dock unless ?force=1 is explicitly set.
  if (!force) {
    const existing = await env.RECORDINGS.head(r2Key);
    if (existing) {
      return jsonResponse({
        status: "duplicate",
        key: r2Key,
        sessionId,
        sizeBytes: existing.size,
      });
    }
  }

  const durationSec = parsePositiveDuration(request.headers.get("X-Plaud-Duration-Sec"));

  const customMetadata: Record<string, string> = {
    sessionId,
    deviceSerial,
    recordedAtIso,
  };
  if (durationSec !== undefined) {
    customMetadata.durationSec = String(durationSec);
  }

  // Stream request body straight to R2 without buffering in Worker memory.
  const putResult = await env.RECORDINGS.put(r2Key, request.body, {
    httpMetadata: { contentType },
    customMetadata,
  });

  if (!putResult) {
    return jsonResponse({ error: "r2_put_failed" }, 500);
  }

  if (putResult.size === 0) {
    await env.RECORDINGS.delete(r2Key);
    return jsonResponse({ error: "empty_body" }, 400);
  }

  const params: TranscribeJobParams = {
    r2Key,
    sessionId,
    deviceSerial,
    recordedAtIso,
    sizeBytes: putResult.size,
    contentType,
    durationSec,
  };

  const workflowId = force ? `plaud-${sessionId}-${Date.now()}` : `plaud-${sessionId}`;
  try {
    const instance = await env.TRANSCRIBE_WORKFLOW.create({
      id: workflowId,
      params,
    });

    return jsonResponse({
      status: "queued",
      key: r2Key,
      sessionId,
      sizeBytes: putResult.size,
      workflowId: instance.id,
    });
  } catch (err) {
    if (!force && isWorkflowAlreadyExistsError(err)) {
      return jsonResponse({
        status: "duplicate",
        key: r2Key,
        sessionId,
        sizeBytes: putResult.size,
        workflowId,
      });
    }

    // Remove freshly uploaded orphan object so the ESP32 dock cleanly retries on next sync.
    if (!force) {
      await env.RECORDINGS.delete(r2Key).catch(() => {});
    }
    const detail = err instanceof Error ? err.message : String(err);
    return jsonResponse({ error: "workflow_enqueue_failed", detail }, 502);
  }
}

async function handleListRecordings(request: Request, url: URL, env: Env): Promise<Response> {
  if (!verifyBearerToken(request.headers.get("Authorization"), env.INGEST_API_TOKEN)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  const rawLimit = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;
  const subPrefix = url.searchParams.get("prefix") ?? "";
  const prefix = subPrefix.startsWith("recordings/")
    ? subPrefix
    : `recordings/${subPrefix.replace(/^\/+/, "")}`;

  const listed = await env.RECORDINGS.list({
    prefix,
    limit,
    // Supported by R2 runtime to populate httpMetadata & customMetadata on list results.
    include: ["customMetadata", "httpMetadata"],
  } as R2ListOptions);

  const recordings = listed.objects.map((obj) => ({
    key: obj.key,
    sizeBytes: obj.size,
    uploaded: obj.uploaded?.toISOString?.() ?? undefined,
    contentType: obj.httpMetadata?.contentType ?? "audio/ogg",
    metadata: obj.customMetadata ?? {},
  }));

  return jsonResponse({
    count: recordings.length,
    truncated: listed.truncated,
    recordings,
  });
}

async function handleSessionStatus(request: Request, url: URL, env: Env): Promise<Response> {
  if (!verifyBearerToken(request.headers.get("Authorization"), env.INGEST_API_TOKEN)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  const rawSession = url.pathname.slice("/status/".length);
  let decodedSession: string;
  try {
    decodedSession = decodeURIComponent(rawSession);
  } catch {
    return jsonResponse({ error: "invalid_session_id" }, 400);
  }
  const sessionId = sanitizeSegment(decodedSession, "");
  if (!sessionId) {
    return jsonResponse({ error: "invalid_session_id" }, 400);
  }

  const workflowId = url.searchParams.get("workflow_id") || `plaud-${sessionId}`;
  let workflowStatus: { status: string; error?: { name: string; message: string }; output?: unknown } | null = null;

  if (env.TRANSCRIBE_WORKFLOW.get) {
    try {
      const instance = await env.TRANSCRIBE_WORKFLOW.get(workflowId);
      workflowStatus = await instance.status();
    } catch {
      workflowStatus = null;
    }
  }

  const recording = await findRecordingBySessionId(env, sessionId);
  let transcript: unknown = null;
  let signedAudioUrl: string | undefined;

  if (recording) {
    const keys = transcriptKeysForRecording(recording.key);
    const transcriptObj = await env.RECORDINGS.get(keys.jsonKey);
    if (transcriptObj) {
      try {
        transcript = await transcriptObj.json();
      } catch {
        transcript = null;
      }
    }

    if (url.searchParams.get("sign") === "1" && env.DOWNLOAD_SIGNING_SECRET) {
      const ttlSeconds = Number(env.SIGNED_URL_TTL_SECONDS ?? "604800") || 604800;
      const baseUrl = env.PUBLIC_BASE_URL?.trim() || `${url.protocol}//${url.host}`;
      signedAudioUrl = await buildSignedRecordingUrl(
        baseUrl,
        recording.key,
        env.DOWNLOAD_SIGNING_SECRET,
        ttlSeconds,
      );
    }
  }

  if (!recording && !workflowStatus) {
    return jsonResponse({ error: "not_found", sessionId }, 404);
  }

  return jsonResponse({
    sessionId,
    workflowId,
    workflow: workflowStatus,
    recording: recording
      ? {
          key: recording.key,
          sizeBytes: recording.size,
          metadata: recording.customMetadata ?? {},
        }
      : null,
    transcript,
    ...(signedAudioUrl ? { signedAudioUrl } : {}),
  });
}

async function handleReprocess(request: Request, url: URL, env: Env): Promise<Response> {
  if (!verifyBearerToken(request.headers.get("Authorization"), env.INGEST_API_TOKEN)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  const rawSession = url.pathname.slice("/reprocess/".length);
  let decodedSession: string;
  try {
    decodedSession = decodeURIComponent(rawSession);
  } catch {
    return jsonResponse({ error: "invalid_session_id" }, 400);
  }

  const sessionId = sanitizeSegment(decodedSession, "");
  if (!sessionId) {
    return jsonResponse({ error: "invalid_session_id" }, 400);
  }

  const recording = await findRecordingBySessionId(env, sessionId);
  if (!recording) {
    return jsonResponse({ error: "not_found", sessionId }, 404);
  }

  const meta = recording.customMetadata ?? {};
  const params: TranscribeJobParams = {
    r2Key: recording.key,
    sessionId,
    deviceSerial: meta.deviceSerial || "plaud-note",
    recordedAtIso: meta.recordedAtIso || resolveRecordedAtIso(null, sessionId),
    sizeBytes: recording.size,
    contentType: recording.httpMetadata?.contentType || "audio/ogg",
    durationSec: parsePositiveDuration(meta.durationSec ?? null),
  };

  const workflowId = `plaud-${sessionId}-reprocess-${Date.now()}`;
  const instance = await env.TRANSCRIBE_WORKFLOW.create({
    id: workflowId,
    params,
  });

  return jsonResponse({
    status: "queued",
    key: recording.key,
    sessionId,
    sizeBytes: recording.size,
    workflowId: instance.id,
  });
}

async function handlePrivateDownload(request: Request, url: URL, env: Env): Promise<Response> {
  const encodedKey = url.pathname.slice("/recordings/".length);
  const r2Key = decodeR2KeyPath(encodedKey);
  if (!r2Key || !r2Key.startsWith("recordings/")) {
    return jsonResponse({ error: "invalid_key" }, 400);
  }

  const verification = await verifySignedRecordingRequest(
    r2Key,
    url.searchParams.get("exp"),
    url.searchParams.get("sig"),
    env.DOWNLOAD_SIGNING_SECRET,
  );
  if (!verification.valid) {
    return jsonResponse({ error: "forbidden", reason: verification.reason }, 403);
  }

  const filename = sanitizeSegment(r2Key.split("/").pop() ?? "recording.ogg", "recording.ogg");
  const disposition = url.searchParams.get("download") === "1" ? "attachment" : "inline";

  if (request.method === "HEAD") {
    const head = await env.RECORDINGS.head(r2Key);
    if (!head) {
      return jsonResponse({ error: "not_found" }, 404);
    }
    const headers = new Headers();
    head.writeHttpMetadata(headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "audio/ogg");
    }
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "private, max-age=3600");
    headers.set("Content-Disposition", `${disposition}; filename="${filename}"`);
    headers.set("ETag", head.httpEtag);
    headers.set("Content-Length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = request.headers.get("Range");
  let object: R2ObjectBody | null;
  try {
    object = rangeHeader
      ? await env.RECORDINGS.get(r2Key, { range: request.headers })
      : await env.RECORDINGS.get(r2Key);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (rangeHeader && /range|unsatisfiable|416/i.test(msg)) {
      const head = await env.RECORDINGS.head(r2Key);
      const h = new Headers();
      if (head) h.set("Content-Range", `bytes */${head.size}`);
      return new Response(null, { status: 416, headers: h });
    }
    throw err;
  }

  if (!object) {
    return jsonResponse({ error: "not_found" }, 404);
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "audio/ogg");
  }
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "private, max-age=3600");
  headers.set("Content-Disposition", `${disposition}; filename="${filename}"`);
  headers.set("ETag", object.httpEtag);

  if (rangeHeader) {
    const fallback = parseRangeHeaderFallback(rangeHeader, object.size);
    if (fallback === "unsatisfiable") {
      await object.body?.cancel().catch(() => {});
      headers.set("Content-Range", `bytes */${object.size}`);
      return new Response(null, { status: 416, headers });
    }

    if (object.range) {
      const resolved = resolveByteRange(object.range, object.size);
      if (!resolved) {
        await object.body?.cancel().catch(() => {});
        headers.set("Content-Range", `bytes */${object.size}`);
        return new Response(null, { status: 416, headers });
      }
      headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${object.size}`);
      headers.set("Content-Length", String(resolved.length));
      return new Response(object.body, { status: 206, headers });
    }
    // If the Range header syntax was invalid/ignored by R2, fall through and serve 200 full body per RFC 9110.
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}

function badgePngResponse(
  label: string,
  tone: "ok" | "error",
  width: number,
): Response {
  const png = renderBadgePng(label, {
    width,
    height: 28,
    bgRgb: tone === "ok" ? [220, 252, 231] : [254, 226, 226],
    fgRgb: tone === "ok" ? [22, 101, 52] : [153, 27, 27],
    borderRgb: tone === "ok" ? [134, 239, 172] : [252, 165, 165],
  });

  return new Response(png, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
    },
  });
}

function isSafeTranscriptJsonKey(rawKey: string): boolean {
  if (!rawKey.startsWith("transcripts/") || !rawKey.endsWith(".json")) return false;
  const parts = rawKey.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && !seg.includes("\\"));
}

async function handleForwardBadge(
  url: URL,
  env: Env,
  options?: HandleRequestOptions,
): Promise<Response> {
  const keyParam = url.searchParams.get("key");
  const sectionParam = url.searchParams.get("section");
  const targetParam = url.searchParams.get("target");
  const expParam = url.searchParams.get("exp");
  const sigParam = url.searchParams.get("sig");

  const rawWidth = Number(url.searchParams.get("w") ?? "120");
  const width = Number.isFinite(rawWidth) ? Math.max(80, Math.min(240, Math.round(rawWidth))) : 120;

  if (!env.DOWNLOAD_SIGNING_SECRET) {
    return jsonResponse({ error: "signing_not_configured" }, 500);
  }

  const verification = await verifySignedForwardRequest(
    keyParam,
    sectionParam,
    targetParam,
    expParam,
    sigParam,
    env.DOWNLOAD_SIGNING_SECRET,
  );
  if (!verification.valid) {
    if (verification.reason === "link expired") {
      return badgePngResponse("! EXPIRED", "error", width);
    }
    return jsonResponse({ error: "forbidden", reason: verification.reason }, 403);
  }

  if (!keyParam || !isSafeTranscriptJsonKey(keyParam)) {
    return jsonResponse({ error: "invalid_key" }, 400);
  }

  const targets = parseForwardTargets(env.FORWARD_TARGETS);
  const target = targets.find((t) => t.id === targetParam);
  if (!target) {
    return badgePngResponse("! NO TARGET", "error", width);
  }

  const obj = await env.RECORDINGS.get(keyParam);
  if (!obj) {
    return badgePngResponse("! NOT FOUND", "error", width);
  }

  let saved: { transcript?: TranscriptionResult };
  try {
    saved = (await obj.json()) as { transcript?: TranscriptionResult };
  } catch {
    return badgePngResponse("! BAD DATA", "error", width);
  }

  const transcript = saved.transcript;
  if (!transcript || typeof transcript.text !== "string") {
    return badgePngResponse("! BAD DATA", "error", width);
  }

  const sections = transcript.sections && transcript.sections.length > 0 ? transcript.sections : undefined;
  let subject: string;
  let plainBody: string;

  if (sectionParam === "all") {
    subject = buildSubjectFromSections(sections, transcript.text);
    plainBody = sections
      ? sections.length === 1
        ? sections[0]!.text
        : sections.map((s) => `${s.title}\n\n${s.text}`).join("\n\n---\n\n")
      : transcript.text;
  } else {
    const idx = Number(sectionParam);
    if (!Number.isInteger(idx) || idx < 0 || !sections || idx >= sections.length) {
      return badgePngResponse("! BAD PART", "error", width);
    }
    const chosen = sections[idx]!;
    subject = chosen.title;
    plainBody = chosen.text;
  }

  const from = env.FORWARD_EMAIL_FROM?.trim() || env.EMAIL_FROM?.trim();
  if (!from) {
    return badgePngResponse("! FAILED", "error", width);
  }

  const emailPayload = {
    from,
    to: [target.email],
    subject,
    text: plainBody,
  };

  if (options?.ctx) {
    // Return the PNG badge immediately once verified + loaded from R2 so the UI flips to
    // "+ SENT" as soon as the click reaches the Worker, while waitUntil finishes SMTP safely.
    const bgSend = sendPlainTextEmail(env, emailPayload, {
      smtpDialer: options.smtpDialer,
    }).catch((err) => {
      console.error(
        "Async forward badge email send failed:",
        err instanceof Error ? err.message : String(err),
      );
    });
    options.ctx.waitUntil(bgSend);
    return badgePngResponse("+ SENT", "ok", width);
  }

  try {
    await sendPlainTextEmail(env, emailPayload, { smtpDialer: options?.smtpDialer });
  } catch (err) {
    console.error(
      "Forward badge email send failed:",
      err instanceof Error ? err.message : String(err),
    );
    return badgePngResponse("! FAILED", "error", width);
  }

  return badgePngResponse("+ SENT", "ok", width);
}
