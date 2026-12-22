#!/usr/bin/env node
//! Local end-to-end integration test running the REAL Cloudflare `workerd` runtime via `wrangler dev`
//! (real R2 emulation + real local Cloudflare Workflows engine + real `cloudflare:sockets` TCP SMTP)
//! against local mock Gemini Files/Interactions HTTP + local TCP SMTP servers.
//!
//! Uses a built-in synthetic RFC 7845 Ogg Opus fixture by default so `pnpm test:e2e` works on a fresh
//! clone with zero external files. Optionally pass a real `.ogg` path as the first CLI argument.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const CLOUD_DIR = resolve(import.meta.dirname, "..");
const SESSION_ID = "1700000001";
const INGEST_TOKEN = "local-e2e-ingest-token";
const SIGNING_SECRET = "local-e2e-signing-secret";
const SMTP_USER = "owner@smtp.example";
const SMTP_PASS = "local-e2e-app-password";
const GEMINI_KEY = "AIza_local_e2e_key";

function oggCrc32(page) {
  let crc = 0;
  for (let i = 0; i < page.length; i++) {
    crc ^= page[i] << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000_0000) !== 0 ? ((crc << 1) ^ 0x04c1_1db7) >>> 0 : (crc << 1) >>> 0;
    }
  }
  return crc >>> 0;
}

function buildOggPage(headerType, granulePos, serial, pageSeq, packets) {
  const segTable = [];
  let bodyLen = 0;
  for (const pkt of packets) {
    bodyLen += pkt.byteLength;
    let rem = pkt.byteLength;
    while (rem >= 255) {
      segTable.push(255);
      rem -= 255;
    }
    segTable.push(rem);
  }
  const page = new Uint8Array(27 + segTable.length + bodyLen);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53], 0);
  page[4] = 0;
  page[5] = headerType;
  view.setUint32(6, granulePos >>> 0, true);
  view.setUint32(10, Math.floor(granulePos / 0x1_0000_0000) >>> 0, true);
  view.setUint32(14, serial >>> 0, true);
  view.setUint32(18, pageSeq >>> 0, true);
  view.setUint32(22, 0, true);
  page[26] = segTable.length;
  page.set(segTable, 27);
  let off = 27 + segTable.length;
  for (const pkt of packets) {
    page.set(pkt, off);
    off += pkt.byteLength;
  }
  view.setUint32(22, oggCrc32(page), true);
  return page;
}

function buildSyntheticOggOpus(frameCount = 150) {
  const serial = 0x504c4155;
  const opusHead = new Uint8Array(19);
  opusHead.set(new TextEncoder().encode("OpusHead"), 0);
  opusHead[8] = 1;
  opusHead[9] = 1;
  const headView = new DataView(opusHead.buffer);
  headView.setUint16(10, 312, true);
  headView.setUint32(12, 16_000, true);
  headView.setInt16(16, 0, true);
  opusHead[18] = 0;

  const vendor = new TextEncoder().encode("plaud-dock-e2e");
  const opusTags = new Uint8Array(8 + 4 + vendor.byteLength + 4);
  opusTags.set(new TextEncoder().encode("OpusTags"), 0);
  const tagView = new DataView(opusTags.buffer);
  tagView.setUint32(8, vendor.byteLength, true);
  opusTags.set(vendor, 12);
  tagView.setUint32(12 + vendor.byteLength, 0, true);

  const pages = [
    buildOggPage(0x02, 0, serial, 0, [opusHead]),
    buildOggPage(0x00, 0, serial, 1, [opusTags]),
  ];

  const frame = new Uint8Array(80);
  frame[0] = 0xb8;
  let granule = 0;
  let pageSeq = 2;
  for (let i = 0; i < frameCount; i += 50) {
    const count = Math.min(50, frameCount - i);
    granule += count * 960;
    const isLast = i + count >= frameCount;
    const pkts = Array.from({ length: count }, () => frame);
    pages.push(buildOggPage(isLast ? 0x04 : 0x00, granule, serial, pageSeq++, pkts));
  }

  return Buffer.concat(pages.map((p) => Buffer.from(p)));
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolvePort(addr.port));
    });
    srv.on("error", reject);
  });
}

async function readIncomingBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

/** Minimal RFC 5321 TCP SMTP test server accepting AUTH PLAIN + DATA over real sockets. */
function startMockSmtpServer(expectedUser, expectedPass) {
  const messages = [];
  const expectedAuthToken = Buffer.from(`\0${expectedUser}\0${expectedPass}`).toString("base64");

  const server = net.createServer((socket) => {
    let buf = "";
    let inData = false;
    let dataAccum = "";
    let state = { mailFrom: "", rcptTo: [], authed: false };

    socket.write("220 mock-smtp.local ESMTP ready\r\n");

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx === -1) break;
          dataAccum += buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          inData = false;
          messages.push({
            mailFrom: state.mailFrom,
            rcptTo: [...state.rcptTo],
            authed: state.authed,
            raw: dataAccum,
          });
          dataAccum = "";
          socket.write("250 2.0.0 Ok: queued\r\n");
          continue;
        }

        const nl = buf.indexOf("\r\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);

        if (line.startsWith("EHLO ") || line.startsWith("HELO ")) {
          socket.write("250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (line.startsWith("AUTH PLAIN ")) {
          const token = line.slice("AUTH PLAIN ".length).trim();
          if (token === expectedAuthToken) {
            state.authed = true;
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else {
            socket.write("535 5.7.8 Invalid credentials\r\n");
          }
        } else if (line.startsWith("MAIL FROM:")) {
          state.mailFrom = line.slice("MAIL FROM:".length).trim();
          socket.write("250 2.1.0 Ok\r\n");
        } else if (line.startsWith("RCPT TO:")) {
          state.rcptTo.push(line.slice("RCPT TO:".length).trim());
          socket.write("250 2.1.5 Ok\r\n");
        } else if (line === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (line === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("502 Command not implemented\r\n");
        }
      }
    });
  });

  return { server, messages };
}

function decodeMimePart(rawMime, contentTypePrefix) {
  const idx = rawMime.indexOf(`Content-Type: ${contentTypePrefix}`);
  assert.ok(idx !== -1, `MIME part ${contentTypePrefix} not found`);
  const blankLine = rawMime.indexOf("\r\n\r\n", idx);
  const bodyStart = blankLine + 4;
  const nextBoundary = rawMime.indexOf("\r\n--", bodyStart);
  const b64 = rawMime.slice(bodyStart, nextBoundary).replace(/\s+/g, "");
  return Buffer.from(b64, "base64").toString("utf8");
}

async function waitForHealth(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {
      // keep polling until wrangler dev binds
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`wrangler dev did not become healthy at ${baseUrl}/health within ${timeoutMs}ms`);
}

async function pollWorkflowComplete(baseUrl, sessionId, workflowId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastPayload = null;
  while (Date.now() < deadline) {
    const url = `${baseUrl}/status/${sessionId}?sign=1&workflow_id=${encodeURIComponent(workflowId)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
    });
    if (res.ok) {
      lastPayload = await res.json();
      const st = lastPayload?.workflow?.status;
      if (st === "complete") return lastPayload;
      if (st === "errored" || st === "terminated") {
        throw new Error(`Workflow ${workflowId} failed: ${JSON.stringify(lastPayload.workflow)}`);
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(
    `Workflow ${workflowId} did not complete within ${timeoutMs}ms (last: ${JSON.stringify(lastPayload)})`,
  );
}

async function main() {
  const customAudioPath = process.argv[2] ? resolve(process.argv[2]) : null;
  const realOgg = customAudioPath ? readFileSync(customAudioPath) : buildSyntheticOggOpus(150);
  const realOggHash = sha256Hex(realOgg);
  console.log(
    `[e2e] Using ${customAudioPath ? `recording ${customAudioPath}` : "synthetic Ogg Opus fixture"} (${realOgg.byteLength} B, sha256=${realOggHash.slice(0, 12)}...)`,
  );

  const geminiUploads = [];
  const geminiInteractions = [];
  const geminiDeletes = [];
  let mockHttpBase = "";

  // 1. Start local mock Gemini Files API + Interactions API HTTP server
  const mockHttpServer = http.createServer(async (req, res) => {
    try {
      const bodyBuf = await readIncomingBody(req);

      if (req.method === "POST" && req.url === "/upload/v1beta/files") {
        assert.equal(req.headers["x-goog-api-key"], GEMINI_KEY);
        assert.equal(req.headers["x-goog-upload-protocol"], "resumable");
        assert.equal(req.headers["x-goog-upload-command"], "start");
        const meta = JSON.parse(bodyBuf.toString("utf8"));
        const uploadId = `file_${geminiUploads.length + 1}`;
        res.writeHead(200, {
          "x-goog-upload-url": `${mockHttpBase}/upload/session/${uploadId}?name=${encodeURIComponent(meta?.file?.display_name ?? "audio.ogg")}`,
        });
        res.end();
        return;
      }

      if (req.method === "POST" && req.url?.startsWith("/upload/session/")) {
        assert.equal(req.headers["x-goog-upload-command"], "upload, finalize");
        const parsedUrl = new URL(req.url, mockHttpBase);
        const uploadId = parsedUrl.pathname.split("/").pop();
        const filename = parsedUrl.searchParams.get("name") ?? "audio.ogg";
        geminiUploads.push({
          uploadId,
          filename,
          size: bodyBuf.byteLength,
          sha256: sha256Hex(bodyBuf),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            file: {
              name: `files/${uploadId}`,
              displayName: filename,
              mimeType: "audio/ogg",
              sizeBytes: String(bodyBuf.byteLength),
              uri: `${mockHttpBase}/v1beta/files/${uploadId}`,
              state: "ACTIVE",
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/v1beta/interactions") {
        assert.equal(req.headers["x-goog-api-key"], GEMINI_KEY);
        const payload = JSON.parse(bodyBuf.toString("utf8"));
        const interactionId = `v1_local_${geminiInteractions.length + 1}`;
        geminiInteractions.push({ id: interactionId, payload, polls: 0 });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: interactionId,
            status: "in_progress",
            model: payload.model,
          }),
        );
        return;
      }

      if (req.method === "GET" && req.url?.startsWith("/v1beta/interactions/")) {
        assert.equal(req.headers["x-goog-api-key"], GEMINI_KEY);
        const interactionId = req.url.split("/").pop();
        const idx = geminiInteractions.findIndex((it) => it.id === interactionId);
        assert.ok(idx !== -1, `Unknown interaction ${interactionId}`);
        geminiInteractions[idx].polls += 1;
        const n = idx + 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: interactionId,
            status: "completed",
            steps: [
              {
                type: "model_output",
                content: [
                  {
                    type: "text",
                    text: `Local workerd E2E transcript #${n} for Plaud recording.`,
                    annotations: [
                      {
                        type: "word_info",
                        text: "Local",
                        language_code: "en-US",
                        start_offset: "0.100s",
                        end_offset: "0.400s",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/v1beta/models/gemini-helium:generateContent") {
        assert.equal(req.headers["x-goog-api-key"], GEMINI_KEY);
        const payload = JSON.parse(bodyBuf.toString("utf8"));
        const inputText = payload?.contents?.[0]?.parts?.[0]?.text ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        sections: [
                          { title: "Local E2E Topic One", text: `${inputText} (part 1)` },
                          { title: "Local E2E Topic Two", text: "Second topic body for forwarding." },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "DELETE" && req.url?.startsWith("/v1beta/files/")) {
        assert.equal(req.headers["x-goog-api-key"], GEMINI_KEY);
        geminiDeletes.push(req.url);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }

      res.writeHead(404);
      res.end("not found");
    } catch (err) {
      console.error("[e2e mock http error]", err);
      res.writeHead(500);
      res.end(String(err));
    }
  });

  await new Promise((r) => mockHttpServer.listen(0, "127.0.0.1", r));
  const mockHttpPort = mockHttpServer.address().port;
  mockHttpBase = `http://127.0.0.1:${mockHttpPort}`;

  // 2. Start local TCP SMTP server to verify real `cloudflare:sockets` delivery from workerd
  const { server: mockSmtpServer, messages: smtpMessages } = startMockSmtpServer(
    SMTP_USER,
    SMTP_PASS,
  );
  await new Promise((r) => mockSmtpServer.listen(0, "127.0.0.1", r));
  const mockSmtpPort = mockSmtpServer.address().port;
  console.log(
    `[e2e] Mock Gemini API on ${mockHttpBase}, Mock TCP SMTP on 127.0.0.1:${mockSmtpPort}`,
  );

  // 3. Spawn real `wrangler dev` with isolated temp persistence
  const workerPort = await getFreePort();
  const workerBase = `http://127.0.0.1:${workerPort}`;
  const persistDir = mkdtempSync(resolve(tmpdir(), "plaud-dock-e2e-"));
  const wranglerLogs = [];

  const wranglerArgs = [
    "exec",
    "wrangler",
    "dev",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(workerPort),
    "--persist-to",
    persistDir,
    "--show-interactive-dev-session=false",
    "--var",
    `INGEST_API_TOKEN:${INGEST_TOKEN}`,
    "--var",
    `DOWNLOAD_SIGNING_SECRET:${SIGNING_SECRET}`,
    "--var",
    `EMAIL_PROVIDER:smtp`,
    "--var",
    `SMTP_HOST:127.0.0.1`,
    "--var",
    `SMTP_PORT:${mockSmtpPort}`,
    "--var",
    `SMTP_TLS:off`,
    "--var",
    `SMTP_USER:${SMTP_USER}`,
    "--var",
    `SMTP_PASS:${SMTP_PASS}`,
    "--var",
    `STT_PROVIDER:gemini`,
    "--var",
    `GEMINI_API_BASE_URL:${mockHttpBase}`,
    "--var",
    `GEMINI_API_KEY:${GEMINI_KEY}`,
    "--var",
    `PUBLIC_BASE_URL:${workerBase}`,
    "--var",
    `DISPLAY_TIMEZONE:UTC`,
    "--var",
    `EMAIL_FROM:Plaud Dock <${SMTP_USER}>`,
    "--var",
    `EMAIL_TO:${SMTP_USER},backup@smtp.example`,
    "--var",
    `FORWARD_EMAIL_FROM:alias@smtp.example`,
    "--var",
    `FORWARD_TARGETS:Workspace A=wsa@smtp.example,Workspace B=wsb@smtp.example`,
  ];

  const wrangler = spawn("pnpm", wranglerArgs, {
    cwd: CLOUD_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  wrangler.stdout.on("data", (d) => wranglerLogs.push(d.toString()));
  wrangler.stderr.on("data", (d) => wranglerLogs.push(d.toString()));

  try {
    const health = await waitForHealth(workerBase);
    console.log("[e2e] Worker healthy:", JSON.stringify(health));
    assert.equal(health.ok, true);
    assert.equal(health.sttProvider, "gemini");
    assert.equal(health.emailProvider, "smtp");

    // 4. Auth & empty-body rejections
    const unauth = await fetch(`${workerBase}/upload`, { method: "POST", body: realOgg });
    assert.equal(unauth.status, 401);

    const emptyRes = await fetch(`${workerBase}/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: new Uint8Array(),
    });
    assert.equal(emptyRes.status, 400);

    // 5. Upload real Plaud Note `.ogg`
    const uploadRes = await fetch(`${workerBase}/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        "Content-Type": "audio/ogg",
        "X-Plaud-Session-Id": SESSION_ID,
        "X-Plaud-Serial": "888000000000000001",
      },
      body: realOgg,
    });
    assert.equal(uploadRes.status, 200);
    const uploadJson = await uploadRes.json();
    console.log("[e2e] Upload queued:", JSON.stringify(uploadJson));
    assert.equal(uploadJson.status, "queued");
    assert.equal(uploadJson.sizeBytes, realOgg.byteLength);

    // 6. Deduplication check
    const dupRes = await fetch(`${workerBase}/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        "Content-Type": "audio/ogg",
        "X-Plaud-Session-Id": SESSION_ID,
      },
      body: realOgg,
    });
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json()).status, "duplicate");

    // 7. Wait for real local Cloudflare Workflow to finish all 3 steps (including real TCP SMTP!)
    const statusJson = await pollWorkflowComplete(workerBase, SESSION_ID, uploadJson.workflowId);
    console.log("[e2e] Workflow completed:", JSON.stringify(statusJson.workflow.output));
    assert.equal(statusJson.workflow.status, "complete");
    assert.equal(statusJson.workflow.output.emailSent, true);
    assert.equal(
      statusJson.workflow.output.emailId,
      `<plaud-dock-${uploadJson.workflowId}@smtp.example>`,
    );
    assert.ok(statusJson.transcript?.ogg?.valid, "Expected parsed Ogg Opus metadata in saved JSON");
    assert.ok(statusJson.transcript?.transcript?.durationSec > 1, "Expected Ogg Opus durationSec > 1s");

    // 8. Verify mock Gemini Files + Interactions API streamed exact `.ogg` bytes and deleted temp file
    assert.equal(geminiUploads.length, 1);
    assert.equal(geminiUploads[0].size, realOgg.byteLength);
    assert.equal(geminiUploads[0].sha256, realOggHash);
    assert.equal(geminiInteractions.length, 1);
    assert.equal(geminiInteractions[0].payload.model, "gemini-transcribe-1");
    assert.equal(geminiInteractions[0].payload.background, true);
    assert.equal(geminiInteractions[0].payload.generation_config.transcription_config.mode, "smart");
    assert.equal(geminiDeletes.length, 1);

    // 9. Verify real TCP SMTP server received authenticated multipart MIME email
    assert.equal(smtpMessages.length, 1);
    const msg = smtpMessages[0];
    assert.equal(msg.authed, true);
    assert.equal(msg.mailFrom, `<${SMTP_USER}>`);
    assert.deepEqual(msg.rcptTo, [`<${SMTP_USER}>`, "<backup@smtp.example>"]);

    const decodedText = decodeMimePart(msg.raw, "text/plain");
    const decodedHtml = decodeMimePart(msg.raw, "text/html");
    assert.ok(decodedText.includes("Local workerd E2E transcript #1"));
    assert.ok(decodedHtml.includes("Download .ogg"));
    assert.ok(decodedHtml.includes("Local E2E Topic One"));
    assert.ok(decodedHtml.includes("Local E2E Topic Two"));
    assert.ok(decodedHtml.includes("Send full note:"));

    const forwardUrlMatch = decodedHtml.match(
      new RegExp(`${workerBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/forward-badge\\.png\\?[^"\\s]+section=1[^"\\s]+target=workspace-b[^"\\s]*`),
    );
    assert.ok(forwardUrlMatch, "Signed section forward-badge URL missing from SMTP HTML");
    const forwardRes = await fetch(forwardUrlMatch[0]);
    assert.equal(forwardRes.status, 200);
    assert.equal(forwardRes.headers.get("content-type"), "image/png");
    // Forward badge returns immediately and finishes SMTP asynchronously via ctx.waitUntil
    for (let i = 0; i < 40 && smtpMessages.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(smtpMessages.length, 2, "Expected forwarded plain-text email over TCP SMTP");
    const fwdMsg = smtpMessages[1];
    assert.equal(fwdMsg.mailFrom, "<alias@smtp.example>");
    assert.deepEqual(fwdMsg.rcptTo, ["<wsb@smtp.example>"]);
    assert.ok(fwdMsg.raw.includes("Content-Type: text/plain; charset=utf-8"));
    assert.ok(!fwdMsg.raw.includes("text/html"));
    assert.ok(fwdMsg.raw.includes("Subject: Local E2E Topic Two\r\n"));

    const signedUrlMatch = decodedText.match(
      new RegExp(`${workerBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/recordings/\\S+`),
    );
    assert.ok(signedUrlMatch, "Signed recording URL missing from SMTP email text");
    const signedUrl = signedUrlMatch[0];

    // 10. Verify private download route: unsigned 403, full 200, attachment, HEAD, Range 206, suffix Range 206, 416
    const unsigned = await fetch(`${workerBase}/recordings/${uploadJson.key}`);
    assert.equal(unsigned.status, 403);

    const fullDownload = await fetch(signedUrl);
    assert.equal(fullDownload.status, 200);
    assert.equal(
      fullDownload.headers.get("content-disposition"),
      `inline; filename="plaud_${SESSION_ID}.ogg"`,
    );
    const downloadedBuf = Buffer.from(await fullDownload.arrayBuffer());
    assert.equal(sha256Hex(downloadedBuf), realOggHash, "Downloaded audio hash mismatch!");

    const attachDownload = await fetch(`${signedUrl}&download=1`);
    assert.equal(attachDownload.status, 200);
    assert.equal(
      attachDownload.headers.get("content-disposition"),
      `attachment; filename="plaud_${SESSION_ID}.ogg"`,
    );

    const headRes = await fetch(signedUrl, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), String(realOgg.byteLength));

    const rangeRes = await fetch(signedUrl, { headers: { Range: "bytes=0-63" } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-63/${realOgg.byteLength}`);
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), realOgg.subarray(0, 64));

    const suffixRes = await fetch(signedUrl, { headers: { Range: "bytes=-32" } });
    assert.equal(suffixRes.status, 206);
    assert.equal(
      suffixRes.headers.get("content-range"),
      `bytes ${realOgg.byteLength - 32}-${realOgg.byteLength - 1}/${realOgg.byteLength}`,
    );
    assert.deepEqual(
      Buffer.from(await suffixRes.arrayBuffer()),
      realOgg.subarray(realOgg.byteLength - 32),
    );

    const badRange = await fetch(signedUrl, { headers: { Range: "bytes=9999999-99999999" } });
    assert.equal(badRange.status, 416);

    // 11. Verify authenticated GET /recordings list & POST /reprocess/:sessionId
    const listRes = await fetch(`${workerBase}/recordings`, {
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.count, 1);
    assert.equal(listJson.recordings[0].key, uploadJson.key);

    const reprocessRes = await fetch(`${workerBase}/reprocess/${SESSION_ID}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
    });
    assert.equal(reprocessRes.status, 200);
    const reprocessJson = await reprocessRes.json();
    const reprocessStatus = await pollWorkflowComplete(
      workerBase,
      SESSION_ID,
      reprocessJson.workflowId,
    );
    assert.equal(reprocessStatus.workflow.status, "complete");
    assert.equal(geminiUploads.length, 2);
    assert.equal(geminiInteractions.length, 2);
    assert.equal(geminiDeletes.length, 2);
    assert.equal(smtpMessages.length, 3);

    console.log("[e2e] ALL LOCAL WORKERD + R2 + WORKFLOWS + CLOUDFLARE:SOCKETS SMTP E2E CHECKS PASSED!");
  } catch (err) {
    console.error("[e2e] FAILED:", err);
    console.error("[e2e] Recent wrangler dev output:\n" + wranglerLogs.slice(-25).join(""));
    process.exitCode = 1;
  } finally {
    wrangler.kill("SIGTERM");
    await new Promise((r) => mockHttpServer.close(r));
    await new Promise((r) => mockSmtpServer.close(r));
    rmSync(persistDir, { recursive: true, force: true });
  }
}

main();
