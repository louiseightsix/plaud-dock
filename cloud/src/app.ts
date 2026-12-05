//! Core HTTP router (separated from `cloudflare:workers` WorkflowEntrypoint for easy unit testing).

import { verifyBearerToken, verifySignedRecordingRequest } from "./signing";
import type { Env, TranscribeJobParams } from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function sanitizeSegment(input: string, fallback: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
  return cleaned || fallback;
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({ ok: true, service: "plaud-dock-worker" });
  }

  if (request.method === "POST" && url.pathname === "/upload") {
    return handleUpload(request, url, env);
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

  if (!request.body) {
    return jsonResponse({ error: "empty_body" }, 400);
  }

  const rawSessionId =
    request.headers.get("X-Plaud-Session-Id") ??
    url.searchParams.get("session_id") ??
    String(Math.floor(Date.now() / 1000));
  const sessionId = sanitizeSegment(rawSessionId, String(Math.floor(Date.now() / 1000)));

  const deviceSerial = sanitizeSegment(
    request.headers.get("X-Plaud-Serial") ?? url.searchParams.get("serial") ?? "plaud-note",
    "plaud-note",
  );

  const sessionUnix = Number(sessionId);
  const recordedAtIso =
    request.headers.get("X-Plaud-Recorded-At") ??
    (Number.isFinite(sessionUnix) && sessionUnix > 1_000_000_000
      ? new Date(sessionUnix * 1000).toISOString()
      : new Date().toISOString());

  const datePrefix = recordedAtIso.slice(0, 10); // YYYY-MM-DD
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

  const durationHeader = request.headers.get("X-Plaud-Duration-Sec");
  const durationSec = durationHeader ? Number(durationHeader) : undefined;

  const customMetadata: Record<string, string> = {
    sessionId,
    deviceSerial,
    recordedAtIso,
  };
  if (durationSec && Number.isFinite(durationSec)) {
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

  const params: TranscribeJobParams = {
    r2Key,
    sessionId,
    deviceSerial,
    recordedAtIso,
    sizeBytes: putResult.size,
    contentType,
    durationSec: durationSec && Number.isFinite(durationSec) ? durationSec : undefined,
  };

  const workflowId = force ? `plaud-${sessionId}-${Date.now()}` : `plaud-${sessionId}`;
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
}

async function handlePrivateDownload(request: Request, url: URL, env: Env): Promise<Response> {
  const encodedKey = url.pathname.slice("/recordings/".length);
  const r2Key = encodedKey
    .split("/")
    .map((seg) => decodeURIComponent(seg))
    .join("/");

  const verification = await verifySignedRecordingRequest(
    r2Key,
    url.searchParams.get("exp"),
    url.searchParams.get("sig"),
    env.DOWNLOAD_SIGNING_SECRET,
  );
  if (!verification.valid) {
    return jsonResponse({ error: "forbidden", reason: verification.reason }, 403);
  }

  const rangeHeader = request.headers.get("Range");
  const object = rangeHeader
    ? await env.RECORDINGS.get(r2Key, { range: request.headers })
    : await env.RECORDINGS.get(r2Key);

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
  headers.set("ETag", object.httpEtag);

  if (request.method === "HEAD") {
    headers.set("Content-Length", String(object.size));
    return new Response(null, { status: 200, headers });
  }

  if (rangeHeader && object.range && "offset" in object.range && "length" in object.range) {
    const start = object.range.offset ?? 0;
    const length = object.range.length ?? object.size - start;
    const end = start + length - 1;
    headers.set("Content-Range", `bytes ${start}-${end}/${object.size}`);
    headers.set("Content-Length", String(length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}
