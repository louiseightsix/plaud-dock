#!/usr/bin/env node
//! Live smoke test against the deployed Cloudflare Worker using credentials in `cloud/.dev.vars`.
//!
//! Usage:
//!   pnpm smoke:live <path-to-audio.ogg> [--force]
//!   pnpm smoke:live --reprocess <session-id>

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const CLOUD_DIR = resolve(import.meta.dirname, "..");
const DEV_VARS_PATH = resolve(CLOUD_DIR, ".dev.vars");

function loadDevVars(path) {
  const vars = {};
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return vars;
}

async function main() {
  const vars = loadDevVars(DEV_VARS_PATH);
  const baseUrl = (vars.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  const token = vars.INGEST_API_TOKEN || "";

  if (!baseUrl || baseUrl.includes("<your-subdomain>") || baseUrl.includes("your-subdomain")) {
    console.error("Set a real PUBLIC_BASE_URL in cloud/.dev.vars first.");
    process.exit(1);
  }
  if (!token) {
    console.error("INGEST_API_TOKEN is missing from cloud/.dev.vars.");
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const reprocess = args.includes("--reprocess");
  const positionalArg = args.find((a) => !a.startsWith("-"));

  if (!positionalArg) {
    console.error("Usage:");
    console.error("  pnpm smoke:live <path-to-audio.ogg> [--force]");
    console.error("  pnpm smoke:live --reprocess <session-id>");
    process.exit(1);
  }

  let audioPath = null;
  let audioBytes = null;
  let sessionId = positionalArg;

  if (!reprocess) {
    audioPath = resolve(positionalArg);
    if (!existsSync(audioPath)) {
      console.error(`Audio file not found: ${audioPath}`);
      process.exit(1);
    }
    sessionId =
      /plaud_(\d+)\./.exec(audioPath)?.[1] ?? String(Math.floor(Date.now() / 1000));
    audioBytes = readFileSync(audioPath);
  }

  console.log(`[smoke] Checking ${baseUrl}/health ...`);
  const healthRes = await fetch(`${baseUrl}/health`);
  const health = await healthRes.json();
  if (!healthRes.ok || !health.ok) {
    throw new Error(`Health check failed (${healthRes.status}): ${JSON.stringify(health)}`);
  }
  console.log("[smoke] Health:", JSON.stringify(health));

  let uploadJson;
  if (reprocess) {
    console.log(`[smoke] Reprocessing existing session=${sessionId} ...`);
    const reRes = await fetch(`${baseUrl}/reprocess/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    uploadJson = await reRes.json();
    if (!reRes.ok) {
      throw new Error(`Reprocess failed (${reRes.status}): ${JSON.stringify(uploadJson)}`);
    }
    console.log("[smoke] Reprocess response:", JSON.stringify(uploadJson));
  } else {
    const uploadUrl = `${baseUrl}/upload${force ? "?force=1" : ""}`;
    console.log(`[smoke] Uploading ${audioPath} (${audioBytes.byteLength} B, session=${sessionId}) ...`);
    const uploadRes = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "audio/ogg",
        "X-Plaud-Session-Id": sessionId,
        "X-Plaud-Serial": "888-smoke-test",
      },
      body: audioBytes,
    });
    uploadJson = await uploadRes.json();
    if (!uploadRes.ok) {
      throw new Error(`Upload failed (${uploadRes.status}): ${JSON.stringify(uploadJson)}`);
    }
    console.log("[smoke] Upload response:", JSON.stringify(uploadJson));
  }

  const workflowId = uploadJson.workflowId || `plaud-${sessionId}`;
  console.log(`[smoke] Polling workflow ${workflowId} ...`);
  const deadline = Date.now() + 180_000;
  let statusJson = null;

  while (Date.now() < deadline) {
    const stRes = await fetch(
      `${baseUrl}/status/${encodeURIComponent(sessionId)}?sign=1&workflow_id=${encodeURIComponent(workflowId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (stRes.ok) {
      statusJson = await stRes.json();
      const wfState = statusJson?.workflow?.status;
      if (wfState === "complete") break;
      if (wfState === "errored" || wfState === "terminated") {
        throw new Error(`Workflow failed: ${JSON.stringify(statusJson.workflow, null, 2)}`);
      }
      console.log(`[smoke]   status=${wfState ?? "pending"} ...`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }

  if (statusJson?.workflow?.status !== "complete") {
    throw new Error(`Timed out waiting for workflow: ${JSON.stringify(statusJson)}`);
  }

  console.log("[smoke] Workflow complete!");
  console.log("[smoke] Output:", JSON.stringify(statusJson.workflow.output, null, 2));
  console.log("[smoke] Transcript:", statusJson.transcript?.transcript?.text ?? "(none)");

  if (statusJson.signedAudioUrl) {
    const dlRes = await fetch(statusJson.signedAudioUrl, {
      headers: { Range: "bytes=0-3" },
    });
    const magic = Buffer.from(await dlRes.arrayBuffer()).toString("utf8");
    console.log(`[smoke] Signed Range download: HTTP ${dlRes.status}, magic=${JSON.stringify(magic)}`);
    if (dlRes.status !== 206 || magic !== "OggS") {
      throw new Error(`Unexpected signed download result: status=${dlRes.status} magic=${magic}`);
    }
  }

  console.log("[smoke] Live E2E smoke test succeeded — check your email inbox!");
}

main().catch((err) => {
  console.error("[smoke] FAILED:", err);
  process.exit(1);
});
