import { describe, expect, it } from "vitest";
import { handleRequest } from "./app";
import { renderTranscriptEmail } from "./email";
import { buildSignedRecordingUrl, verifyBearerToken, verifySignedRecordingRequest } from "./signing";
import type { Env, TranscribeJobParams } from "./types";

function createMockEnv() {
  const store = new Map<string, { body: Uint8Array; contentType: string }>();
  const createdWorkflows: Array<{ id?: string; params: TranscribeJobParams }> = [];

  const mockBucket = {
    async head(key: string) {
      const item = store.get(key);
      return item ? { key, size: item.body.byteLength } : null;
    },
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | Uint8Array | string,
      opts?: { httpMetadata?: { contentType?: string } },
    ) {
      let bytes: Uint8Array;
      if (value instanceof ReadableStream) {
        bytes = new Uint8Array(await new Response(value).arrayBuffer());
      } else if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        bytes = value;
      }
      store.set(key, {
        body: bytes,
        contentType: opts?.httpMetadata?.contentType ?? "audio/ogg",
      });
      return { key, size: bytes.byteLength };
    },
    async get(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        key,
        size: item.body.byteLength,
        httpEtag: '"mock-etag"',
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(item.body);
            controller.close();
          },
        }),
        writeHttpMetadata(headers: Headers) {
          headers.set("Content-Type", item.contentType);
        },
      };
    },
  };

  const env: Env = {
    RECORDINGS: mockBucket as unknown as R2Bucket,
    AI: {} as Ai,
    TRANSCRIBE_WORKFLOW: {
      async create(opts) {
        createdWorkflows.push(opts);
        return { id: opts.id ?? "wf-1" };
      },
    },
    INGEST_API_TOKEN: "test-ingest-secret",
    DOWNLOAD_SIGNING_SECRET: "test-signing-secret",
    RESEND_API_KEY: "re_test",
    PUBLIC_BASE_URL: "https://dock.example.com",
  };

  return { env, store, createdWorkflows };
}

describe("signing & auth", () => {
  it("validates bearer tokens in constant time", () => {
    expect(verifyBearerToken("Bearer my-secret", "my-secret")).toBe(true);
    expect(verifyBearerToken("Bearer wrong", "my-secret")).toBe(false);
    expect(verifyBearerToken(null, "my-secret")).toBe(false);
  });

  it("signs, verifies, and rejects expired or tampered R2 links", async () => {
    const key = "recordings/2026-12-04/plaud_1764880000.ogg";
    const urlStr = await buildSignedRecordingUrl(
      "https://dock.example.com",
      key,
      "super-secret",
      3600,
      1_700_000_000,
    );
    const url = new URL(urlStr);
    const exp = url.searchParams.get("exp");
    const sig = url.searchParams.get("sig");

    expect(
      (await verifySignedRecordingRequest(key, exp, sig, "super-secret", 1_700_000_100)).valid,
    ).toBe(true);
    expect(
      (await verifySignedRecordingRequest(key, exp, sig, "super-secret", 1_700_005_000)).valid,
    ).toBe(false);
    expect(
      (await verifySignedRecordingRequest("recordings/other.ogg", exp, sig, "super-secret", 1_700_000_100)).valid,
    ).toBe(false);
  });
});

describe("Worker HTTP endpoints", () => {
  it("rejects unauthorized uploads", async () => {
    const { env } = createMockEnv();
    const res = await handleRequest(
      new Request("https://dock.example.com/upload", { method: "POST", body: "ogg" }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it("streams upload to R2, enqueues workflow, deduplicates, and serves signed download", async () => {
    const { env, createdWorkflows } = createMockEnv();
    const audioBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);

    const uploadRes = await handleRequest(
      new Request("https://dock.example.com/upload", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-secret",
          "Content-Type": "audio/ogg",
          "X-Plaud-Session-Id": "1764880000",
          "X-Plaud-Serial": "888000000000000001",
        },
        body: audioBytes,
      }),
      env,
    );
    expect(uploadRes.status).toBe(200);
    const body = (await uploadRes.json()) as { status: string; key: string; workflowId: string };
    expect(body.status).toBe("queued");
    expect(body.key).toMatch(/^recordings\/\d{4}-\d{2}-\d{2}\/plaud_1764880000\.ogg$/);
    expect(createdWorkflows).toHaveLength(1);

    // Duplicate upload should not re-trigger workflow
    const dupRes = await handleRequest(
      new Request("https://dock.example.com/upload", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-secret",
          "X-Plaud-Session-Id": "1764880000",
        },
        body: audioBytes,
      }),
      env,
    );
    expect(((await dupRes.json()) as { status: string }).status).toBe("duplicate");
    expect(createdWorkflows).toHaveLength(1);

    // Unsigned download is rejected
    const forbidden = await handleRequest(
      new Request(`https://dock.example.com/recordings/${body.key}`),
      env,
    );
    expect(forbidden.status).toBe(403);

    // Signed download returns the exact audio bytes
    const signedUrl = await buildSignedRecordingUrl(
      "https://dock.example.com",
      body.key,
      env.DOWNLOAD_SIGNING_SECRET,
      3600,
    );
    const okDownload = await handleRequest(new Request(signedUrl), env);
    expect(okDownload.status).toBe(200);
    expect(new Uint8Array(await okDownload.arrayBuffer())).toEqual(audioBytes);
  });

  it("renders transcript email with private audio link", () => {
    const rendered = renderTranscriptEmail(
      {
        r2Key: "recordings/2026-12-04/plaud_1764880000.ogg",
        sessionId: "1764880000",
        deviceSerial: "888000000000000001",
        recordedAtIso: "2026-12-04T20:00:00.000Z",
        sizeBytes: 34_816,
        contentType: "audio/ogg",
        durationSec: 125,
      },
      {
        provider: "workers-ai-whisper",
        model: "@cf/openai/whisper-large-v3-turbo",
        text: "Hello from the custom Plaud dock!",
      },
      "https://dock.example.com/recordings/test?exp=999&sig=abc",
      7,
    );
    expect(rendered.subject).toContain("2026-12-04");
    expect(rendered.text).toContain("Hello from the custom Plaud dock!");
    expect(rendered.html).toContain("Listen / Download Audio (.ogg)");
  });
});
