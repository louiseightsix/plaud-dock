import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "./app";
import { renderBadgePng } from "./badge";
import {
  badgeWidthForLabel,
  buildSubjectFromSections,
  buildSubjectFromTranscript,
  parseEmailRecipients,
  parseForwardTargets,
  renderTranscriptEmail,
  resolveEmailProvider,
  sendPlainTextEmail,
  sendTranscriptEmail,
} from "./email";
import { inspectOggOpus, inspectOggOpusFromR2 } from "./ogg";
import { runTranscriptionPipeline, type StepRunner } from "./pipeline";
import { resolveSectionModel, segmentTranscriptWithGemini } from "./sections";
import {
  buildSignedForwardUrl,
  buildSignedRecordingUrl,
  verifyBearerToken,
  verifySignedForwardRequest,
  verifySignedRecordingRequest,
} from "./signing";
import {
  buildMimeMessage,
  extractEmailAddress,
  sendSmtpEmail,
  type SmtpDialer,
  type SmtpSocketLike,
} from "./smtp";
import { resolveSttProvider, transcribeAudio } from "./transcribe";
import type { Env, TranscribeJobParams, WorkflowInstanceHandle } from "./types";

interface StoredObject {
  body: Uint8Array;
  contentType: string;
  customMetadata: Record<string, string>;
  uploaded: Date;
}

function parseMockRange(
  rangeInput: R2Range | Headers | undefined,
  totalSize: number,
): { start: number; end: number; rangeObj: R2Range } | "unsatisfiable" | null {
  if (!rangeInput) return null;
  if (rangeInput instanceof Headers) {
    const raw = rangeInput.get("Range");
    if (!raw) return null;
    const m = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim());
    if (!m) return null;
    const [, startStr, endStr] = m;
    if (!startStr && endStr) {
      const suffix = Number(endStr);
      if (suffix <= 0 || totalSize === 0) return "unsatisfiable";
      const length = Math.min(totalSize, suffix);
      return { start: totalSize - length, end: totalSize - 1, rangeObj: { suffix } };
    }
    const start = Number(startStr);
    if (!Number.isInteger(start) || start < 0 || start >= totalSize) return "unsatisfiable";
    const end = endStr ? Math.min(totalSize - 1, Number(endStr)) : totalSize - 1;
    if (!Number.isInteger(end) || end < start) return "unsatisfiable";
    return {
      start,
      end,
      rangeObj: { offset: start, length: end - start + 1 },
    };
  }
  return null;
}

function createMockEnv(overrides: Partial<Env> = {}) {
  const store = new Map<string, StoredObject>();
  const createdWorkflows: Array<{ id?: string; params: TranscribeJobParams }> = [];
  const workflowStatuses = new Map<
    string,
    { status: string; error?: { name: string; message: string }; output?: unknown }
  >();
  let workflowCreateError: Error | null = null;

  const mockBucket = {
    async head(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        key,
        size: item.body.byteLength,
        httpEtag: '"mock-etag"',
        uploaded: item.uploaded,
        httpMetadata: { contentType: item.contentType },
        customMetadata: item.customMetadata,
        writeHttpMetadata(headers: Headers) {
          headers.set("Content-Type", item.contentType);
        },
      };
    },
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | Uint8Array | string,
      opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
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
      const entry: StoredObject = {
        body: bytes,
        contentType: opts?.httpMetadata?.contentType ?? "audio/ogg",
        customMetadata: opts?.customMetadata ?? {},
        uploaded: new Date("2026-12-06T00:00:00.000Z"),
      };
      store.set(key, entry);
      return { key, size: bytes.byteLength };
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string; limit?: number }) {
      const prefix = opts?.prefix ?? "";
      const limit = opts?.limit ?? 1000;
      const objects = Array.from(store.entries())
        .filter(([k]) => k.startsWith(prefix))
        .slice(0, limit)
        .map(([key, item]) => ({
          key,
          size: item.body.byteLength,
          uploaded: item.uploaded,
          httpMetadata: { contentType: item.contentType },
          customMetadata: item.customMetadata,
        }));
      return { objects, truncated: false, cursor: undefined };
    },
    async get(key: string, opts?: R2GetOptions) {
      const item = store.get(key);
      if (!item) return null;

      const parsed = parseMockRange(opts?.range, item.body.byteLength);
      if (parsed === "unsatisfiable") {
        throw new Error("The requested range is not satisfiable (416)");
      }
      const slice = parsed ? item.body.subarray(parsed.start, parsed.end + 1) : item.body;
      return {
        key,
        size: item.body.byteLength,
        httpEtag: '"mock-etag"',
        uploaded: item.uploaded,
        httpMetadata: { contentType: item.contentType },
        customMetadata: item.customMetadata,
        range: parsed ? parsed.rangeObj : undefined,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
        async arrayBuffer() {
          return slice.slice().buffer;
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(slice));
        },
        writeHttpMetadata(headers: Headers) {
          headers.set("Content-Type", item.contentType);
        },
      };
    },
  };

  const env: Env = {
    RECORDINGS: mockBucket as unknown as R2Bucket,
    AI: {
      async run() {
        return {
          text: "Default mock transcription.",
          transcription_info: { language: "en", duration: 7.6 },
        };
      },
    } as unknown as Ai,
    TRANSCRIBE_WORKFLOW: {
      async create(opts) {
        if (workflowCreateError) {
          throw workflowCreateError;
        }
        const id = opts.id ?? `wf-${createdWorkflows.length + 1}`;
        createdWorkflows.push({ id, params: opts.params });
        workflowStatuses.set(id, { status: "queued" });
        return { id };
      },
      async get(id: string): Promise<WorkflowInstanceHandle> {
        const st = workflowStatuses.get(id);
        if (!st) {
          throw new Error(`Workflow instance not found: ${id}`);
        }
        return {
          id,
          async status() {
            return st;
          },
        };
      },
    },
    INGEST_API_TOKEN: "test-ingest-secret",
    DOWNLOAD_SIGNING_SECRET: "test-signing-secret",
    RESEND_API_KEY: "re_test",
    PUBLIC_BASE_URL: "https://dock.example.com",
    EMAIL_FROM: "Plaud Dock <dock@example.com>",
    EMAIL_TO: "owner@example.com",
    ...overrides,
  };

  return {
    env,
    store,
    createdWorkflows,
    workflowStatuses,
    setWorkflowCreateError(err: Error | null) {
      workflowCreateError = err;
    },
  };
}

function createImmediateStepRunner() {
  const executedSteps: string[] = [];
  const step: StepRunner = {
    async do<T>(name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
      executedSteps.push(name);
      const cb = (typeof configOrCb === "function" ? configOrCb : maybeCb) as () => Promise<T>;
      return cb();
    },
  };
  return { step, executedSteps };
}

function oggCrc32(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.length; i++) {
    crc ^= page[i]! << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000_0000) !== 0 ? ((crc << 1) ^ 0x04c1_1db7) >>> 0 : (crc << 1) >>> 0;
    }
  }
  return crc >>> 0;
}

function buildOggPage(
  headerType: number,
  granulePos: number,
  serial: number,
  pageSeq: number,
  packets: Uint8Array[],
): Uint8Array {
  const segTable: number[] = [];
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
  page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  page[4] = 0; // version
  page[5] = headerType;
  view.setUint32(6, granulePos >>> 0, true);
  view.setUint32(10, Math.floor(granulePos / 0x1_0000_0000) >>> 0, true);
  view.setUint32(14, serial >>> 0, true);
  view.setUint32(18, pageSeq >>> 0, true);
  view.setUint32(22, 0, true); // CRC placeholder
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

/** Synthesize a valid RFC 7845 mono Ogg Opus container matching Plaud Note framing (16 kHz input, 312 pre-skip). */
function buildSyntheticOggOpus(frameCount = 150): Uint8Array {
  const serial = 0x504c4155;
  const opusHead = new Uint8Array(19);
  opusHead.set(new TextEncoder().encode("OpusHead"), 0);
  opusHead[8] = 1; // version
  opusHead[9] = 1; // channels (mono)
  const headView = new DataView(opusHead.buffer);
  headView.setUint16(10, 312, true); // pre-skip
  headView.setUint32(12, 16_000, true); // input sample rate
  headView.setInt16(16, 0, true); // output gain
  opusHead[18] = 0; // mapping family

  const vendor = new TextEncoder().encode("plaud-dock-test");
  const opusTags = new Uint8Array(8 + 4 + vendor.byteLength + 4);
  opusTags.set(new TextEncoder().encode("OpusTags"), 0);
  const tagView = new DataView(opusTags.buffer);
  tagView.setUint32(8, vendor.byteLength, true);
  opusTags.set(vendor, 12);
  tagView.setUint32(12 + vendor.byteLength, 0, true);

  const pages: Uint8Array[] = [
    buildOggPage(0x02, 0, serial, 0, [opusHead]),
    buildOggPage(0x00, 0, serial, 1, [opusTags]),
  ];

  // Minimal 80-byte CELT wideband Opus frames (TOC 0xB8), 50 frames (1 s) per page, +960 samples/frame @ 48 kHz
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

  const totalLen = pages.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of pages) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

const SAMPLE_OGG = buildSyntheticOggOpus(150); // ~2.99 s across 5 Ogg pages

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signing & auth", () => {
  it("validates bearer tokens in constant time", () => {
    expect(verifyBearerToken("Bearer my-secret", "my-secret")).toBe(true);
    expect(verifyBearerToken("bearer   my-secret  ", "my-secret")).toBe(true);
    expect(verifyBearerToken("Bearer wrong", "my-secret")).toBe(false);
    expect(verifyBearerToken("Basic my-secret", "my-secret")).toBe(false);
    expect(verifyBearerToken(null, "my-secret")).toBe(false);
    expect(verifyBearerToken("Bearer my-secret", "")).toBe(false);
  });

  it("signs, verifies, and rejects expired, malformed, or tampered R2 links", async () => {
    const key = "recordings/2026-12-04/plaud_1764880000.ogg";
    const urlStr = await buildSignedRecordingUrl(
      "https://dock.example.com/",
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
      (await verifySignedRecordingRequest(key, exp, sig, "super-secret", 1_700_005_000)).reason,
    ).toBe("link expired");
    expect(
      (await verifySignedRecordingRequest("recordings/other.ogg", exp, sig, "super-secret", 1_700_000_100))
        .reason,
    ).toBe("invalid signature");
    expect(
      (await verifySignedRecordingRequest(key, exp, "not-hex", "super-secret", 1_700_000_100))
        .reason,
    ).toBe("malformed sig");
  });
});

describe("Ogg Opus container inspection", () => {
  it("rejects non-Ogg and truncated buffers", () => {
    expect(inspectOggOpus(new Uint8Array())).toEqual({ valid: false, pageCount: 0 });
    expect(inspectOggOpus(new TextEncoder().encode("not an ogg file"))).toEqual({
      valid: false,
      pageCount: 0,
    });
  });

  it("extracts OpusHead metadata and exact duration from an Ogg Opus recording", () => {
    const info = inspectOggOpus(SAMPLE_OGG);

    expect(info.valid).toBe(true);
    expect(info.channels).toBe(1);
    expect(info.preSkip).toBe(312);
    expect(info.inputSampleRate).toBe(16_000);
    expect(info.pageCount).toBe(5);
    expect(info.durationSec).toBeCloseTo((150 * 960 - 312) / 48_000, 2);
  });

  it("extracts exact duration from >256 KB R2 Ogg Opus recordings via 4 KB head + 64 KB suffix range reads", async () => {
    const largeOgg = buildSyntheticOggOpus(4_000); // ~326 KB (> 256 KB full-read threshold, 80s audio)
    expect(largeOgg.byteLength).toBeGreaterThan(262_144);

    const { env } = createMockEnv();
    await env.RECORDINGS.put("recordings/2026-12-12/large.ogg", largeOgg);

    const fullInfo = inspectOggOpus(largeOgg);
    const rangedInfo = await inspectOggOpusFromR2(
      env.RECORDINGS,
      "recordings/2026-12-12/large.ogg",
      largeOgg.byteLength,
    );

    expect(rangedInfo.valid).toBe(true);
    expect(rangedInfo.channels).toBe(fullInfo.channels);
    expect(rangedInfo.preSkip).toBe(fullInfo.preSkip);
    expect(rangedInfo.inputSampleRate).toBe(fullInfo.inputSampleRate);
    expect(rangedInfo.lastGranulePosition).toBe(fullInfo.lastGranulePosition);
    expect(rangedInfo.durationSec).toBe(fullInfo.durationSec);
  });
});

describe("STT transcription adapters", () => {
  it("resolves provider aliases cleanly", () => {
    const { env } = createMockEnv();
    expect(resolveSttProvider(env)).toBe("workers-ai-whisper");
    expect(resolveSttProvider({ ...env, GEMINI_API_KEY: "AIza-test" })).toBe("gemini");
    expect(resolveSttProvider({ ...env, STT_PROVIDER: "gemini" })).toBe("gemini");
    expect(resolveSttProvider({ ...env, STT_PROVIDER: "gemini-transcribe-1" })).toBe("gemini");
    expect(resolveSttProvider({ ...env, STT_PROVIDER: "nova-3" })).toBe("workers-ai-nova3");
    expect(resolveSttProvider({ ...env, STT_PROVIDER: "workers-ai-nova3" })).toBe(
      "workers-ai-nova3",
    );
    expect(resolveSttProvider({ ...env, STT_PROVIDER: "parakeet" })).toBe("parakeet");
  });

  it("streams audio to Gemini Files API, polls background gemini-transcribe-1 interaction, and always deletes temp file", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; bodyText?: string }> = [];
    let deletedFile = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      let bodyText: string | undefined;
      if (typeof init?.body === "string") {
        bodyText = init.body;
      } else if (init?.body instanceof Uint8Array) {
        bodyText = `bytes:${init.body.byteLength}`;
      } else if (init?.body instanceof ReadableStream) {
        const buf = await new Response(init.body).arrayBuffer();
        bodyText = `stream:${buf.byteLength}`;
      }
      calls.push({ url, method, headers, bodyText });

      if (url === "https://gemini.mock/upload/v1beta/files" && method === "POST") {
        return new Response("", {
          status: 200,
          headers: { "x-goog-upload-url": "https://gemini.mock/upload/session-1" },
        });
      }
      if (url === "https://gemini.mock/upload/session-1" && method === "POST") {
        return new Response(
          JSON.stringify({
            file: {
              name: "files/plaud123",
              uri: "https://gemini.mock/v1beta/files/plaud123",
              mimeType: "audio/ogg",
              state: "PROCESSING",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://gemini.mock/v1beta/files/plaud123" && method === "GET") {
        return new Response(
          JSON.stringify({
            name: "files/plaud123",
            uri: "https://gemini.mock/v1beta/files/plaud123",
            state: "ACTIVE",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://gemini.mock/v1beta/interactions" && method === "POST") {
        return new Response(
          JSON.stringify({
            id: "v1_interaction_42",
            status: "in_progress",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://gemini.mock/v1beta/interactions/v1_interaction_42" && method === "GET") {
        return new Response(
          JSON.stringify({
            id: "v1_interaction_42",
            status: "completed",
            steps: [
              {
                type: "user_input",
                content: [{ type: "audio", uri: "https://gemini.mock/v1beta/files/plaud123" }],
              },
              {
                type: "model_output",
                content: [
                  {
                    type: "text",
                    text: "Formatted Smart transcript from Gemini Transcribe 1.",
                    annotations: [
                      {
                        type: "word_info",
                        text: "Formatted",
                        language_code: "en-US",
                        start_offset: "0.100s",
                        end_offset: "0.500s",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://gemini.mock/v1beta/files/plaud123" && method === "DELETE") {
        deletedFile = true;
        return new Response("{}", { status: 200 });
      }
      return new Response("unexpected mock request", { status: 500 });
    });

    const { env } = createMockEnv({
      STT_PROVIDER: "gemini",
      GEMINI_API_KEY: "AIza-secret",
      GEMINI_API_BASE_URL: "https://gemini.mock",
      GEMINI_CUSTOM_VOCABULARY: "Plaud, Cloudflare",
      STT_LANGUAGE: "en-US",
    });

    const result = await transcribeAudio(
      env,
      SAMPLE_OGG,
      "plaud_1797113382.ogg",
      "audio/ogg; codecs=opus",
      { durationSec: 8357.7, pollDelaysMs: [0, 0] },
    );

    expect(deletedFile).toBe(true);
    expect(result.provider).toBe("gemini");
    expect(result.model).toBe("gemini-transcribe-1");
    expect(result.text).toBe("Formatted Smart transcript from Gemini Transcribe 1.");
    expect(result.language).toBe("en-US");
    expect(result.wordCount).toBe(7);

    const interactionPost = calls.find((c) => c.url.endsWith("/v1beta/interactions"));
    expect(interactionPost).toBeDefined();
    expect(JSON.parse(interactionPost!.bodyText!)).toEqual({
      model: "gemini-transcribe-1",
      background: true,
      input: [
        {
          type: "audio",
          uri: "https://gemini.mock/v1beta/files/plaud123",
          mime_type: "audio/ogg",
        },
      ],
      generation_config: {
        transcription_config: {
          mode: "smart",
          language_codes: ["en-US"],
          custom_vocabulary: ["Plaud", "Cloudflare"],
        },
      },
    });
  });

  it("still deletes the temporary Gemini file if the background interaction fails, and supports gemini-4-hydrogen fallback", async () => {
    const deletedFiles: string[] = [];
    let shouldFail = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

      if (url.endsWith("/upload/v1beta/files")) {
        return new Response("", {
          status: 200,
          headers: { "x-goog-upload-url": "https://gemini.mock/upload/s2" },
        });
      }
      if (url.endsWith("/upload/s2")) {
        return new Response(
          JSON.stringify({
            file: {
              name: "files/cleanup99",
              uri: "https://gemini.mock/v1beta/files/cleanup99",
              state: "ACTIVE",
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1beta/interactions") && method === "POST") {
        if (shouldFail) {
          return new Response(
            JSON.stringify({
              id: "v1_fail",
              status: "failed",
              error: { message: "audio decode failure" },
            }),
            { status: 200 },
          );
        }
        const reqJson = JSON.parse(String(init?.body ?? "{}")) as {
          input: Array<{ type: string; text?: string }>;
        };
        expect(reqJson.input[0]?.type).toBe("text");
        return new Response(
          JSON.stringify({
            id: "v1_h2",
            status: "completed",
            steps: [
              { type: "user_input", content: reqJson.input },
              {
                type: "model_output",
                content: [{ type: "text", text: "Hydrogen fallback transcript." }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1beta/files/cleanup99") && method === "DELETE") {
        deletedFiles.push(url);
        return new Response("{}", { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });

    const { env } = createMockEnv({
      STT_PROVIDER: "gemini",
      GEMINI_API_KEY: "AIza-secret",
      GEMINI_API_BASE_URL: "https://gemini.mock",
      GEMINI_MODEL: "gemini-4-hydrogen",
    });

    await expect(
      transcribeAudio(env, SAMPLE_OGG, "bad.ogg", "audio/ogg", { pollDelaysMs: [0] }),
    ).rejects.toThrow(/audio decode failure/);
    expect(deletedFiles).toHaveLength(1);

    shouldFail = false;
    const ok = await transcribeAudio(env, SAMPLE_OGG, "ok.ogg", "audio/ogg", { pollDelaysMs: [0] });
    expect(ok.model).toBe("gemini-4-hydrogen");
    expect(ok.text).toBe("Hydrogen fallback transcript.");
    expect(deletedFiles).toHaveLength(2);
  });

  it("calls Workers AI whisper-large-v3-turbo with base64 audio, vad_filter, and optional language", async () => {
    const runSpy = vi.fn().mockResolvedValue({
      text: "  Hello Whisper turbo!  ",
      word_count: 3,
      transcription_info: { language: "en", duration: 4.2 },
      segments: [{ start: 0, end: 4.2, text: " Hello Whisper turbo! " }],
    });
    const { env } = createMockEnv({
      AI: { run: runSpy } as unknown as Ai,
      STT_LANGUAGE: "en",
    });

    const result = await transcribeAudio(env, new Uint8Array([1, 2, 3, 4]), "test.ogg", "audio/ogg");
    expect(runSpy).toHaveBeenCalledWith(
      "@cf/openai/whisper-large-v3-turbo",
      expect.objectContaining({
        audio: "AQIDBA==",
        task: "transcribe",
        vad_filter: true,
        language: "en",
      }),
    );
    expect(result).toEqual({
      provider: "workers-ai-whisper",
      model: "@cf/openai/whisper-large-v3-turbo",
      text: "Hello Whisper turbo!",
      language: "en",
      durationSec: 4.2,
      wordCount: 3,
      segments: [{ start: 0, end: 4.2, text: "Hello Whisper turbo!" }],
    });
  });

  it("rejects audio exceeding the ~24 MB Workers AI Whisper limit", async () => {
    const { env } = createMockEnv();
    const oversized = new Uint8Array(24 * 1024 * 1024 + 1);
    await expect(transcribeAudio(env, oversized, "big.ogg", "audio/ogg")).rejects.toThrow(
      /24 MB Workers AI Whisper limit/,
    );
  });

  it("calls Workers AI Deepgram Nova-3 with privacy opt-out and parses paragraph transcripts", async () => {
    const runSpy = vi.fn().mockResolvedValue({
      results: {
        channels: [
          {
            detected_language: "en",
            alternatives: [
              {
                transcript: "raw fallback",
                paragraphs: { transcript: "Formatted paragraph transcript." },
              },
            ],
          },
        ],
      },
      metadata: { duration: 12.5 },
    });
    const { env } = createMockEnv({
      STT_PROVIDER: "workers-ai-nova3",
      AI: { run: runSpy } as unknown as Ai,
    });

    const result = await transcribeAudio(env, new Uint8Array([9, 8, 7]), "note.ogg", "audio/ogg");
    expect(runSpy).toHaveBeenCalledWith(
      "@cf/deepgram/nova-3",
      expect.objectContaining({
        smart_format: true,
        punctuate: true,
        paragraphs: true,
        mip_opt_out: true,
        detect_language: true,
      }),
    );
    expect(result.text).toBe("Formatted paragraph transcript.");
    expect(result.language).toBe("en");
    expect(result.durationSec).toBe(12.5);
    expect(result.wordCount).toBe(3);
  });

  it("uploads multipart audio to external Parakeet endpoint and handles HTTP errors", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            text: "Parakeet heard every word.",
            language: "en",
            duration: 9.1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(new Response("upstream unavailable", { status: 503 }));

    const { env } = createMockEnv({
      STT_PROVIDER: "parakeet",
      PARAKEET_API_URL: "https://parakeet.example.com/v1/audio/transcriptions",
      PARAKEET_API_KEY: "pk_secret",
    });

    const ok = await transcribeAudio(env, new Uint8Array([0x4f, 0x67]), "plaud_1.ogg", "audio/ogg");
    expect(ok.provider).toBe("parakeet");
    expect(ok.text).toBe("Parakeet heard every word.");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://parakeet.example.com/v1/audio/transcriptions",
      expect.objectContaining({
        method: "POST",
        headers: { Authorization: "Bearer pk_secret" },
      }),
    );

    await expect(
      transcribeAudio(env, new Uint8Array([0x4f, 0x67]), "plaud_1.ogg", "audio/ogg"),
    ).rejects.toThrow(/Parakeet API error \(503\)/);
  });
});

describe("Worker HTTP endpoints", () => {
  it("reports health metadata", async () => {
    const { env } = createMockEnv({ STT_PROVIDER: "workers-ai-nova3", EMAIL_ENABLED: "false" });
    const res = await handleRequest(new Request("https://dock.example.com/health"), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      service: "plaud-dock-worker",
      sttProvider: "workers-ai-nova3",
      emailProvider: "resend",
      emailEnabled: false,
    });
  });

  it("rejects unauthorized, empty, and malformed requests", async () => {
    const { env } = createMockEnv();

    const unauth = await handleRequest(
      new Request("https://dock.example.com/upload", { method: "POST", body: "ogg" }),
      env,
    );
    expect(unauth.status).toBe(401);

    const empty = await handleRequest(
      new Request("https://dock.example.com/upload", {
        method: "POST",
        headers: { Authorization: "Bearer test-ingest-secret" },
        body: new Uint8Array(),
      }),
      env,
    );
    expect(empty.status).toBe(400);

    const badEncoding = await handleRequest(
      new Request("https://dock.example.com/recordings/recordings/%E0%A4%A"),
      env,
    );
    expect(badEncoding.status).toBe(400);

    const traversal = await handleRequest(
      new Request("https://dock.example.com/recordings/recordings/..%2Fsecret.txt?exp=9&sig=00"),
      env,
    );
    expect(traversal.status).toBe(400);
  });

  it("cleans up fresh R2 object when workflow enqueue fails unexpectedly, and treats duplicate workflow IDs as duplicate", async () => {
    const { env, store, setWorkflowCreateError } = createMockEnv();
    const audioBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);

    setWorkflowCreateError(new Error("temporary control-plane outage"));
    const failRes = await handleRequest(
      new Request("https://dock.example.com/upload", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-secret",
          "X-Plaud-Session-Id": "1764881111",
        },
        body: audioBytes,
      }),
      env,
    );
    expect(failRes.status).toBe(502);
    expect(store.size).toBe(0);

    setWorkflowCreateError(new Error("Workflow instance already exists"));
    const raceDupRes = await handleRequest(
      new Request("https://dock.example.com/upload", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-secret",
          "X-Plaud-Session-Id": "1764882222",
        },
        body: audioBytes,
      }),
      env,
    );
    expect(raceDupRes.status).toBe(200);
    expect(((await raceDupRes.json()) as { status: string }).status).toBe("duplicate");
  });

  it("streams upload to R2, deduplicates, serves HEAD/Range/download, lists, checks status, and reprocesses", async () => {
    const { env, createdWorkflows, workflowStatuses } = createMockEnv();
    const audioBytes = new Uint8Array(256);
    for (let i = 0; i < audioBytes.length; i++) audioBytes[i] = i;

    // Invalid X-Plaud-Recorded-At must fall back cleanly instead of injecting bad path segments.
    const uploadRes = await handleRequest(
      new Request("https://dock.example.com/upload", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-secret",
          "Content-Type": "audio/ogg",
          "X-Plaud-Session-Id": "1764880000",
          "X-Plaud-Serial": "888000000000000001",
          "X-Plaud-Recorded-At": "../not-a-valid-date",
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

    // Signed download: full GET, attachment download, HEAD, byte Range, suffix Range, and 416
    const signedUrl = await buildSignedRecordingUrl(
      "https://dock.example.com",
      body.key,
      env.DOWNLOAD_SIGNING_SECRET,
      3600,
    );
    const okDownload = await handleRequest(new Request(signedUrl), env);
    expect(okDownload.status).toBe(200);
    expect(okDownload.headers.get("Content-Disposition")).toBe(
      'inline; filename="plaud_1764880000.ogg"',
    );
    expect(new Uint8Array(await okDownload.arrayBuffer())).toEqual(audioBytes);

    const attachmentDownload = await handleRequest(new Request(`${signedUrl}&download=1`), env);
    expect(attachmentDownload.status).toBe(200);
    expect(attachmentDownload.headers.get("Content-Disposition")).toBe(
      'attachment; filename="plaud_1764880000.ogg"',
    );

    const headRes = await handleRequest(new Request(signedUrl, { method: "HEAD" }), env);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Length")).toBe("256");

    const rangeRes = await handleRequest(
      new Request(signedUrl, { headers: { Range: "bytes=10-19" } }),
      env,
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe("bytes 10-19/256");
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(audioBytes.subarray(10, 20));

    const suffixRes = await handleRequest(
      new Request(signedUrl, { headers: { Range: "bytes=-16" } }),
      env,
    );
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("Content-Range")).toBe("bytes 240-255/256");
    expect(new Uint8Array(await suffixRes.arrayBuffer())).toEqual(audioBytes.subarray(240, 256));

    const badRange = await handleRequest(
      new Request(signedUrl, { headers: { Range: "bytes=9999-10000" } }),
      env,
    );
    expect(badRange.status).toBe(416);

    // Authenticated GET /recordings listing
    const listRes = await handleRequest(
      new Request("https://dock.example.com/recordings?limit=10", {
        headers: { Authorization: "Bearer test-ingest-secret" },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { count: number; recordings: Array<{ key: string }> };
    expect(listJson.count).toBe(1);
    expect(listJson.recordings[0]?.key).toBe(body.key);

    // Authenticated GET /status/:sessionId?sign=1
    workflowStatuses.set(body.workflowId, { status: "complete" });
    const statusRes = await handleRequest(
      new Request("https://dock.example.com/status/1764880000?sign=1", {
        headers: { Authorization: "Bearer test-ingest-secret" },
      }),
      env,
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      workflow: { status: string };
      signedAudioUrl?: string;
    };
    expect(statusJson.workflow.status).toBe("complete");
    expect(statusJson.signedAudioUrl).toContain("/recordings/");

    // Authenticated POST /reprocess/:sessionId
    const reprocessRes = await handleRequest(
      new Request("https://dock.example.com/reprocess/1764880000", {
        method: "POST",
        headers: { Authorization: "Bearer test-ingest-secret" },
      }),
      env,
    );
    expect(reprocessRes.status).toBe(200);
    expect(createdWorkflows).toHaveLength(2);
    expect(createdWorkflows[1]?.id).toMatch(/^plaud-1764880000-reprocess-/);
  });
});

describe("email rendering & Resend delivery", () => {
  it("uses opening transcript words as subject, puts transcript at top, metadata in footer, and sends Idempotency-Key", async () => {
    expect(parseEmailRecipients("a@example.com, b@example.com ,")).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
    expect(buildSubjectFromTranscript("Hello, this is a small test.")).toBe(
      "Hello, this is a small test.",
    );
    expect(
      buildSubjectFromTranscript(
        "Picked up the groceries on the way home and forgot to grab olive oil",
      ),
    ).toBe("Picked up the groceries on the way home…");
    expect(buildSubjectFromTranscript("   ")).toBe("(No speech detected)");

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
        text: "Hello <script>alert(1)</script> from the custom Plaud dock!",
        language: "en",
        wordCount: 8,
      },
      "https://dock.example.com/recordings/test?exp=999&sig=abc",
      7,
      { timezone: "America/New_York" },
    );
    expect(rendered.subject).toBe("Hello <script>alert(1)</script> from the custom Plaud dock!");
    expect(rendered.subject).not.toContain("Plaud Note Transcript");
    expect(rendered.subject).not.toContain("2026");

    // Transcript must come BEFORE metadata footer in both plain text and HTML
    expect(rendered.text.indexOf("Hello <script>")).toBe(0);
    expect(rendered.text.indexOf("Hello <script>")).toBeLessThan(rendered.text.indexOf("Model:"));
    expect(rendered.text).toContain("Dec 04, 2026");
    expect(rendered.text).toContain("Words: 8 | Language: en");

    expect(rendered.html.indexOf("&lt;script&gt;alert(1)&lt;/script&gt;")).toBeLessThan(
      rendered.html.indexOf("<footer"),
    );
    expect(rendered.html).toContain("Download .ogg");
    expect(rendered.html).toContain("download=1");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "email_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const { env } = createMockEnv({
      EMAIL_TO: "one@example.com, two@example.com",
      RESEND_API_BASE_URL: "http://127.0.0.1:4010",
    });

    const sent = await sendTranscriptEmail(env, rendered, { idempotencyKey: "idem-key-1" });
    expect(sent).toEqual({ id: "email_123" });
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:4010/emails",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer re_test",
          "Idempotency-Key": "idem-key-1",
        }),
      }),
    );
  });
});

function createScriptedSmtpSocket(
  onCommand: (line: string, send: (resp: string) => void) => void,
  greeting: string,
  tlsSocketFactory?: () => SmtpSocketLike,
): { socket: SmtpSocketLike; written: string[] } {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const written: string[] = [];
  let inBuf = "";
  let inDataMode = false;
  let dataBuf = "";
  let readCtrl!: ReadableStreamDefaultController<Uint8Array>;

  const send = (resp: string) => readCtrl.enqueue(enc.encode(resp));

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      readCtrl = controller;
      if (greeting) send(greeting);
    },
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      const text = dec.decode(chunk);
      written.push(text);
      inBuf += text;

      while (true) {
        if (inDataMode) {
          const endIdx = inBuf.indexOf("\r\n.\r\n");
          if (endIdx === -1) break;
          dataBuf += inBuf.slice(0, endIdx);
          inBuf = inBuf.slice(endIdx + 5);
          inDataMode = false;
          onCommand(`__DATA__:${dataBuf}`, send);
          dataBuf = "";
          continue;
        }
        const nl = inBuf.indexOf("\r\n");
        if (nl === -1) break;
        const line = inBuf.slice(0, nl);
        inBuf = inBuf.slice(nl + 2);
        if (line === "DATA") {
          inDataMode = true;
        }
        onCommand(line, send);
      }
    },
  });

  const socket: SmtpSocketLike = {
    readable,
    writable,
    async close() {
      try {
        readCtrl.close();
      } catch {
        // already closed
      }
    },
    startTls: tlsSocketFactory ? () => tlsSocketFactory() : undefined,
  };

  return { socket, written };
}

describe("SMTP email delivery (implicit TLS 465 / STARTTLS 587)", () => {
  it("extracts bare envelope addresses and resolves email provider automatically", () => {
    expect(extractEmailAddress("Plaud Dock <owner@example.com>")).toBe("owner@example.com");
    expect(extractEmailAddress("owner@example.com")).toBe("owner@example.com");
    expect(() => extractEmailAddress("bad\r\nheader@example.com")).toThrow();

    const { env } = createMockEnv();
    expect(resolveEmailProvider(env)).toBe("resend");
    expect(resolveEmailProvider({ ...env, SMTP_HOST: "smtp.example.com" })).toBe("smtp");
    expect(resolveEmailProvider({ ...env, EMAIL_PROVIDER: "resend", SMTP_HOST: "smtp.example.com" })).toBe(
      "resend",
    );
  });

  it("encodes UTF-8 subjects (em-dash) and multipart MIME with base64 parts", () => {
    const { raw, messageId } = buildMimeMessage(
      {
        from: "Plaud Dock <you@example.com>",
        to: ["you@example.com"],
        subject: "Plaud Note Transcript — Dec 06, 2026",
        text: "Hello world\n.leading dot line",
        html: "<p>Hello world</p>",
        messageId: "plaud-1700000001",
      },
      "example.com",
    );
    expect(messageId).toBe("<plaud-1700000001@example.com>");
    expect(raw).toContain("Subject: =?UTF-8?B?");
    expect(raw).toContain("Content-Type: multipart/alternative;");
    expect(raw).toContain("Content-Transfer-Encoding: base64");
    expect(raw.endsWith("\r\n.\r\n")).toBe(true);
  });

  it("delivers over implicit TLS port 465 using AUTH PLAIN", async () => {
    const commands: string[] = [];
    let receivedData = "";

    const dialer: SmtpDialer = (addr, opts) => {
      expect(addr).toEqual({ hostname: "smtp.example.com", port: 465 });
      expect(opts.secureTransport).toBe("on");
      const { socket } = createScriptedSmtpSocket((line, send) => {
        if (line.startsWith("__DATA__:")) {
          receivedData = line.slice("__DATA__:".length);
          send("250 2.0.0 Ok: queued as MSG123\r\n");
          return;
        }
        commands.push(line);
        if (line.startsWith("EHLO ")) {
          send("250-smtp.example.com\r\n250-PIPELINING\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (line.startsWith("AUTH PLAIN ")) {
          send("235 2.7.0 Authentication successful\r\n");
        } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) {
          send("250 2.1.0 Ok\r\n");
        } else if (line === "DATA") {
          send("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (line === "QUIT") {
          send("221 2.0.0 Bye\r\n");
        }
      }, "220 smtp.example.com ESMTP ready\r\n");
      return socket;
    };

    const { env } = createMockEnv({
      EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_USER: "you@example.com",
      SMTP_PASS: "app-pass-secret",
      EMAIL_FROM: "Plaud Dock <you@example.com>",
      EMAIL_TO: "you@example.com, archive@example.com",
    });

    const rendered = renderTranscriptEmail(
      {
        r2Key: "recordings/2026-12-06/plaud_1.ogg",
        sessionId: "1",
        deviceSerial: "888001",
        recordedAtIso: "2026-12-06T20:00:00.000Z",
        sizeBytes: 1024,
        contentType: "audio/ogg",
      },
      { provider: "workers-ai-whisper", model: "whisper", text: "SMTP test!" },
      "https://dock.example.com/recordings/test?exp=999&sig=abc",
      7,
    );

    const result = await sendTranscriptEmail(env, rendered, {
      idempotencyKey: "plaud-dock-1",
      smtpDialer: dialer,
    });

    expect(result.id).toBe("<plaud-dock-1@example.com>");
    expect(commands[0]).toBe("EHLO example.com");
    expect(commands[1]).toBe(`AUTH PLAIN ${btoa("\0you@example.com\0app-pass-secret")}`);
    expect(commands[2]).toBe("MAIL FROM:<you@example.com>");
    expect(commands[3]).toBe("RCPT TO:<you@example.com>");
    expect(commands[4]).toBe("RCPT TO:<archive@example.com>");
    expect(commands[5]).toBe("DATA");
    expect(commands[6]).toBe("QUIT");
    expect(receivedData).toContain("From: Plaud Dock <you@example.com>");
    expect(receivedData).toContain("Message-ID: <plaud-dock-1@example.com>");
  });

  it("supports STARTTLS on port 587 with AUTH LOGIN fallback and never leaks passwords on error", async () => {
    let upgradedToTls = false;
    const tlsCommands: string[] = [];

    const dialer: SmtpDialer = (addr, opts) => {
      expect(addr.port).toBe(587);
      expect(opts.secureTransport).toBe("starttls");

      const makeTlsSocket = () => {
        upgradedToTls = true;
        return createScriptedSmtpSocket((line, send) => {
          if (line.startsWith("__DATA__:")) {
            send("250 Ok\r\n");
            return;
          }
          tlsCommands.push(line);
          if (line.startsWith("EHLO ")) {
            send("250-smtp.example.com\r\n250 AUTH LOGIN\r\n");
          } else if (line === "AUTH LOGIN") {
            send("334 VXNlcm5hbWU6\r\n");
          } else if (line === btoa("user@example.com")) {
            send("334 UGFzc3dvcmQ6\r\n");
          } else if (line === btoa("super-secret-pass")) {
            send("235 Authenticated\r\n");
          } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) {
            send("250 Ok\r\n");
          } else if (line === "DATA") {
            send("354 Go ahead\r\n");
          } else if (line === "QUIT") {
            send("221 Bye\r\n");
          }
        }, "").socket;
      };

      return createScriptedSmtpSocket(
        (line, send) => {
          if (line.startsWith("EHLO ")) {
            send("250-smtp.example.com\r\n250 STARTTLS\r\n");
          } else if (line === "STARTTLS") {
            send("220 Ready to start TLS\r\n");
          }
        },
        "220 smtp.example.com ESMTP\r\n",
        makeTlsSocket,
      ).socket;
    };

    const res = await sendSmtpEmail(
      {
        host: "smtp.example.com",
        port: 587,
        username: "user@example.com",
        password: "super-secret-pass",
        tlsMode: "starttls",
      },
      {
        from: "user@example.com",
        to: ["dest@example.com"],
        subject: "STARTTLS test",
        text: "hi",
        html: "<p>hi</p>",
      },
      dialer,
    );
    expect(upgradedToTls).toBe(true);
    expect(res.id).toContain("@example.com>");
    expect(tlsCommands).toContain("AUTH LOGIN");

    // Port 25 must be rejected up-front
    await expect(
      sendSmtpEmail(
        {
          host: "smtp.example.com",
          port: 25,
          username: "u",
          password: "p",
          tlsMode: "off",
        },
        { from: "a@b.com", to: ["c@d.com"], subject: "x", text: "x", html: "x" },
        dialer,
      ),
    ).rejects.toThrow(/port 25 is blocked/i);

    // Failed auth must not leak password in error message
    const badAuthDialer: SmtpDialer = () =>
      createScriptedSmtpSocket((line, send) => {
        if (line.startsWith("EHLO ")) send("250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN ")) send("535 5.7.8 Authentication credentials invalid\r\n");
      }, "220 ready\r\n").socket;

    await expect(
      sendSmtpEmail(
        {
          host: "smtp.example.com",
          port: 465,
          username: "u@example.com",
          password: "MY_ULTRA_SECRET_PASSWORD",
          tlsMode: "on",
        },
        { from: "u@example.com", to: ["u@example.com"], subject: "x", text: "x", html: "x" },
        badAuthDialer,
      ),
    ).rejects.toThrow(/SMTP AUTH PLAIN failed \(535\)/);
  });
});

describe("end-to-end transcription workflow pipeline (Ogg Opus fixture)", () => {
  it("runs upload -> workflow pipeline -> R2 transcript persistence -> verified signed link -> Resend email", async () => {
    const sampleOgg = SAMPLE_OGG;
    const resendPayloads: Array<{ headers: HeadersInit; body: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      resendPayloads.push({
        headers: init?.headers ?? {},
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(JSON.stringify({ id: "email_sample_ogg" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const { env, store, createdWorkflows } = createMockEnv({
      AI: {
        async run() {
          return {
            text: "Testing the autonomous Plaud dock pipeline with a sample recording.",
            transcription_info: { language: "en" },
          };
        },
      } as unknown as Ai,
    });

    // 1. Upload the Ogg Opus fixture
    const uploadRes = await handleRequest(
      new Request("https://dock.example.com/upload", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-secret",
          "Content-Type": "audio/ogg",
          "X-Plaud-Session-Id": "1700000001",
          "X-Plaud-Serial": "888000000000000001",
        },
        body: sampleOgg,
      }),
      env,
    );
    expect(uploadRes.status).toBe(200);
    expect(createdWorkflows).toHaveLength(1);
    const job = createdWorkflows[0]!.params;

    // 2. Execute the workflow pipeline steps
    const { step, executedSteps } = createImmediateStepRunner();
    const summary = await runTranscriptionPipeline(env, job, createdWorkflows[0]!.id!, step);

    expect(executedSteps).toEqual(["transcribe-recording", "sign-audio-link", "send-email"]);
    expect(summary.emailSent).toBe(true);
    expect(summary.emailId).toBe("email_sample_ogg");
    expect(summary.wordCount).toBe(10);
    // Duration should be automatically parsed from the Ogg Opus container
    expect(summary.durationSec).toBeGreaterThan(1);

    // 3. Verify both .txt and .json transcripts were stored in R2
    expect(store.has(summary.transcriptTextKey)).toBe(true);
    expect(store.has(summary.transcriptJsonKey)).toBe(true);
    const savedJson = JSON.parse(
      new TextDecoder().decode(store.get(summary.transcriptJsonKey)!.body),
    ) as { ogg?: { valid: boolean; channels: number }; transcript: { text: string } };
    expect(savedJson.ogg?.valid).toBe(true);
    expect(savedJson.ogg?.channels).toBe(1);
    expect(savedJson.transcript.text).toContain("sample recording");

    // 4. Verify the signed link embedded inside the email actually downloads the exact `.ogg`
    expect(resendPayloads).toHaveLength(1);
    const emailText = String(resendPayloads[0]!.body.text);
    const urlMatch = emailText.match(/https:\/\/dock\.example\.com\/recordings\/\S+/);
    expect(urlMatch).not.toBeNull();
    const downloadRes = await handleRequest(new Request(urlMatch![0]), env);
    expect(downloadRes.status).toBe(200);
    expect(new Uint8Array(await downloadRes.arrayBuffer())).toEqual(sampleOgg);
  });
});

describe("Gemini Helium topic segmentation", () => {
  it("defaults to gemini-helium and supports disabling via GEMINI_SECTION_MODEL=off", () => {
    const { env } = createMockEnv();
    expect(resolveSectionModel(env)).toBe("gemini-helium");
    expect(resolveSectionModel({ ...env, GEMINI_SECTION_MODEL: "off" })).toBeNull();
    expect(resolveSectionModel({ ...env, GEMINI_SECTION_MODEL: "custom-model" })).toBe("custom-model");
  });

  it("splits multi-topic transcripts via gemini-helium structured JSON output", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      sections: [
                        {
                          title: "Enclosure Tolerance Tweaks.",
                          text: "First paragraph on shell clearance.\n\nSecond paragraph on screw bosses.",
                        },
                        {
                          title: "Cloudflare Worker Roadmap",
                          text: "Switch sectioning to Gemini Helium for cleaner topic splits.",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { env } = createMockEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_API_BASE_URL: "https://gemini.example.test",
    });

    const res = await segmentTranscriptWithGemini(
      env,
      "First paragraph on shell clearance. Second paragraph on screw bosses. Switch sectioning to Gemini Helium.",
      { retryDelayMs: 0 },
    );

    expect(res).toEqual({
      model: "gemini-helium",
      sections: [
        {
          title: "Enclosure Tolerance Tweaks",
          text: "First paragraph on shell clearance.\n\nSecond paragraph on screw bosses.",
        },
        {
          title: "Cloudflare Worker Roadmap",
          text: "Switch sectioning to Gemini Helium for cleaner topic splits.",
        },
      ],
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gemini.example.test/v1beta/models/gemini-helium:generateContent",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "x-goog-api-key": "test-gemini-key" }),
      }),
    );
  });

  it("retries once and falls back gracefully to null on persistent API failure", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("upstream unavailable", { status: 503 }));

    const { env } = createMockEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_API_BASE_URL: "https://gemini.example.test",
    });

    const res = await segmentTranscriptWithGemini(env, "Short single-topic voice note.", {
      retryDelayMs: 0,
    });
    expect(res).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalled();
  });

  it("skips segmentation cleanly when GEMINI_API_KEY is absent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { env } = createMockEnv({ GEMINI_API_KEY: undefined });
    const res = await segmentTranscriptWithGemini(env, "Some transcript text.", { retryDelayMs: 0 });
    expect(res).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("plain-text forwarding, target parsing & HMAC signing", () => {
  it("builds a pure text/plain MIME message without HTML when html is omitted", () => {
    const { raw, messageId } = buildMimeMessage(
      {
        from: "sender@example.com",
        to: ["workspace@example.com"],
        subject: "Topic Heading",
        text: "Just the clean section body.",
        messageId: "fwd-test-1",
      },
      "example.com",
    );
    expect(messageId).toBe("<fwd-test-1@example.com>");
    expect(raw).toContain("Content-Type: text/plain; charset=utf-8");
    expect(raw).not.toContain("multipart/alternative");
    expect(raw).not.toContain("text/html");
    expect(raw).toContain("From: sender@example.com");
    expect(raw).toContain("To: workspace@example.com");
  });

  it("parses FORWARD_TARGETS into stable slugged targets and ignores malformed entries", () => {
    const targets = parseForwardTargets(
      "Product=prod@ws.example, Personal Notes=me@ws.example, Product=prod2@ws.example, bad-entry, MissingAt=nope",
    );
    expect(targets).toEqual([
      { id: "product", label: "Product", email: "prod@ws.example" },
      { id: "personal-notes", label: "Personal Notes", email: "me@ws.example" },
      { id: "product-2", label: "Product", email: "prod2@ws.example" },
    ]);
  });

  it("signs and verifies forward badge URLs and checks HMAC before expiry", async () => {
    const secret = "super-secret-signing-key";
    const key = "transcripts/2026-12-22/plaud_1700000001.json";
    const signedUrl = await buildSignedForwardUrl({
      baseUrl: "https://dock.example.com/",
      transcriptJsonKey: key,
      section: "0",
      targetId: "product",
      secret,
      ttlSeconds: 3600,
      badgeWidth: 120,
      nowUnixSec: 1_700_000_000,
    });

    const parsed = new URL(signedUrl);
    expect(parsed.pathname).toBe("/forward-badge.png");
    expect(parsed.searchParams.get("w")).toBe("120");

    const ok = await verifySignedForwardRequest(
      parsed.searchParams.get("key"),
      parsed.searchParams.get("section"),
      parsed.searchParams.get("target"),
      parsed.searchParams.get("exp"),
      parsed.searchParams.get("sig"),
      secret,
      1_700_000_100,
    );
    expect(ok).toEqual({ valid: true });

    // Tampering with section or target invalidates signature
    const tampered = await verifySignedForwardRequest(
      parsed.searchParams.get("key"),
      "1",
      parsed.searchParams.get("target"),
      parsed.searchParams.get("exp"),
      parsed.searchParams.get("sig"),
      secret,
      1_700_000_100,
    );
    expect(tampered).toEqual({ valid: false, reason: "invalid signature" });

    // Valid signature past exp reports link expired
    const expired = await verifySignedForwardRequest(
      parsed.searchParams.get("key"),
      parsed.searchParams.get("section"),
      parsed.searchParams.get("target"),
      parsed.searchParams.get("exp"),
      parsed.searchParams.get("sig"),
      secret,
      1_700_009_999,
    );
    expect(expired).toEqual({ valid: false, reason: "link expired" });

    // Bogus signature past exp still reports invalid signature (not expired)
    const bogusExpired = await verifySignedForwardRequest(
      parsed.searchParams.get("key"),
      parsed.searchParams.get("section"),
      parsed.searchParams.get("target"),
      parsed.searchParams.get("exp"),
      "0".repeat(64),
      secret,
      1_700_009_999,
    );
    expect(bogusExpired).toEqual({ valid: false, reason: "invalid signature" });
  });

  it("sends plain-text email using FORWARD_EMAIL_FROM over SMTP without HTML", async () => {
    const commands: string[] = [];
    let receivedData = "";

    const dialer: SmtpDialer = () => {
      const { socket } = createScriptedSmtpSocket((line, send) => {
        if (line.startsWith("__DATA__:")) {
          receivedData = line.slice("__DATA__:".length);
          send("250 2.0.0 Ok\r\n");
          return;
        }
        commands.push(line);
        if (line.startsWith("EHLO ")) send("250-smtp.example.com\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN ")) send("235 Ok\r\n");
        else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) send("250 Ok\r\n");
        else if (line === "DATA") send("354 Go ahead\r\n");
        else if (line === "QUIT") send("221 Bye\r\n");
      }, "220 smtp.example.com ESMTP ready\r\n");
      return socket;
    };

    const { env } = createMockEnv({
      EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_USER: "dock@example.com",
      SMTP_PASS: "app-pass",
      EMAIL_FROM: "Plaud Dock <dock@example.com>",
      FORWARD_EMAIL_FROM: "alias@workspace.example",
    });

    await sendPlainTextEmail(
      env,
      {
        to: ["inbox@workspace.example"],
        subject: "Roadmap Section",
        text: "Clean forwarded section text.",
      },
      { smtpDialer: dialer },
    );

    expect(commands).toContain("MAIL FROM:<alias@workspace.example>");
    expect(commands).toContain("RCPT TO:<inbox@workspace.example>");
    expect(receivedData).toContain("Content-Type: text/plain; charset=utf-8");
    expect(receivedData).not.toContain("text/html");
  });
});

describe("sectioned digest email HTML & workspace forward pills", () => {
  const sampleJob: TranscribeJobParams = {
    r2Key: "recordings/2026-12-22/plaud_1700000001.ogg",
    sessionId: "1700000001",
    deviceSerial: "888000000000000001",
    recordedAtIso: "2026-12-22T20:00:00Z",
    sizeBytes: 12345,
    contentType: "audio/ogg",
    durationSec: 95,
  };

  it("derives subject from generated section titles and truncates long multi-topic lists cleanly", () => {
    expect(
      buildSubjectFromSections([{ title: "Enclosure Fit Updates", text: "Body" }], "fallback"),
    ).toBe("Enclosure Fit Updates");

    expect(
      buildSubjectFromSections(
        [
          { title: "Hardware Updates", text: "A" },
          { title: "Cloudflare Worker Ideas", text: "B" },
        ],
        "fallback",
      ),
    ).toBe("Hardware Updates · Cloudflare Worker Ideas");

    const truncated = buildSubjectFromSections(
      [
        { title: "Very Long First Topic Title About Mechanical Design", text: "A" },
        { title: "Another Long Second Topic About Firmware Synchronization", text: "B" },
      ],
      "fallback",
      60,
    );
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated.length).toBeLessThanOrEqual(60);
  });

  it("renders proper <p> paragraphs, top full-note pills, and per-section :checked CSS pills for multi-topic notes", () => {
    const rendered = renderTranscriptEmail(
      sampleJob,
      {
        provider: "gemini",
        model: "gemini-transcribe-1",
        text: "Para 1.\n\nPara 2.\n\nSecond topic.",
        sections: [
          { title: "First Topic", text: "Para 1 line A\nline B.\n\nPara 2." },
          { title: "Second Topic", text: "Second topic body." },
        ],
      },
      "https://dock.example.com/recordings/test.ogg?exp=999&sig=abc",
      7,
      {
        forwardButtons: {
          fullNote: [
            { label: "Work", badgeUrl: "https://dock.example.com/forward-badge.png?section=all&target=work", width: badgeWidthForLabel("Work") },
            { label: "Personal", badgeUrl: "https://dock.example.com/forward-badge.png?section=all&target=personal", width: badgeWidthForLabel("Personal") },
          ],
          bySection: [
            [
              { label: "Work", badgeUrl: "https://dock.example.com/forward-badge.png?section=0&target=work", width: badgeWidthForLabel("Work") },
              { label: "Personal", badgeUrl: "https://dock.example.com/forward-badge.png?section=0&target=personal", width: badgeWidthForLabel("Personal") },
            ],
            [
              { label: "Work", badgeUrl: "https://dock.example.com/forward-badge.png?section=1&target=work", width: badgeWidthForLabel("Work") },
              { label: "Personal", badgeUrl: "https://dock.example.com/forward-badge.png?section=1&target=personal", width: badgeWidthForLabel("Personal") },
            ],
          ],
        },
      },
    );

    expect(rendered.subject).toBe("First Topic · Second Topic");
    expect(rendered.text).toContain("## First Topic");
    expect(rendered.text).toContain("## Second Topic");
    expect(rendered.html).toContain("Send full note:");
    expect(rendered.html).toContain(">First Topic</h3>");
    expect(rendered.html).toContain(">Second Topic</h3>");
    expect(rendered.html).toContain("Para 1 line A<br />line B.</p>");
    expect(rendered.html).toContain("Para 2.</p>");
    expect(rendered.html).not.toContain("white-space: pre-wrap");
    // 2 full-note pills + 2 pills per section x 2 sections = 6 checkboxes
    expect(rendered.html.match(/type="checkbox"/g)?.length).toBe(6);
    expect(rendered.html).toContain(".fwd-cb-b0:checked + .fwd-btn-b0 .fwd-badge { background-image: url(\"https://dock.example.com/forward-badge.png?section=all&target=work\")");
    expect(rendered.html).toContain('background-image: url("https://dock.example.com/forward-badge.png?section=1&target=personal")');
    expect(rendered.html).toContain('<span class="fwd-badge"></span>');
    expect(rendered.html).toContain("pointer-events: none;");
  });

  it("renders a single pill row at the top for single-topic notes without duplicating full-note pills", () => {
    const rendered = renderTranscriptEmail(
      sampleJob,
      {
        provider: "gemini",
        model: "gemini-transcribe-1",
        text: "Only one topic here.",
        sections: [{ title: "Solo Topic", text: "Only one topic here." }],
      },
      "https://dock.example.com/recordings/test.ogg?exp=999&sig=abc",
      7,
      {
        forwardButtons: {
          fullNote: [
            { label: "Work", badgeUrl: "https://dock.example.com/forward-badge.png?section=all&target=work", width: 96 },
          ],
        },
      },
    );

    expect(rendered.subject).toBe("Solo Topic");
    expect(rendered.html).not.toContain("Send full note:");
    expect(rendered.html).toContain(">Solo Topic</h3>");
    expect(rendered.html.match(/type="checkbox"/g)?.length).toBe(1);
  });
});

describe("stateless GET /forward-badge.png endpoint & PNG badges", () => {
  it("renders valid PNG headers with requested width and height", () => {
    const png = renderBadgePng("+ SENT", {
      width: 112,
      height: 28,
      bgRgb: [220, 252, 231],
      fgRgb: [22, 101, 52],
    });
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(dv.getUint32(16)).toBe(112); // IHDR width
    expect(dv.getUint32(20)).toBe(28); // IHDR height
  });

  it("forwards a single section and full note as plain-text-only SMTP from FORWARD_EMAIL_FROM", async () => {
    const smtpSent: Array<{ mailFrom: string; rcptTo: string; data: string }> = [];
    const dialer: SmtpDialer = () => {
      let mailFrom = "";
      let rcptTo = "";
      const { socket } = createScriptedSmtpSocket((line, send) => {
        if (line.startsWith("__DATA__:")) {
          smtpSent.push({ mailFrom, rcptTo, data: line.slice("__DATA__:".length) });
          send("250 2.0.0 Ok\r\n");
          return;
        }
        if (line.startsWith("EHLO ")) send("250-smtp.example.com\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN ")) send("235 Ok\r\n");
        else if (line.startsWith("MAIL FROM:")) {
          mailFrom = line;
          send("250 Ok\r\n");
        } else if (line.startsWith("RCPT TO:")) {
          rcptTo = line;
          send("250 Ok\r\n");
        } else if (line === "DATA") send("354 Go ahead\r\n");
        else if (line === "QUIT") send("221 Bye\r\n");
      }, "220 smtp.example.com ESMTP ready\r\n");
      return socket;
    };

    const { env, store } = createMockEnv({
      EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_USER: "dock@example.com",
      SMTP_PASS: "app-pass",
      EMAIL_FROM: "Plaud Dock <dock@example.com>",
      FORWARD_EMAIL_FROM: "louis@workspace.example",
      FORWARD_TARGETS: "Alpha=alpha@workspace.example, Beta=beta@workspace.example",
    });

    const jsonKey = "transcripts/2026-12-22/plaud_1700000099.json";
    store.set(jsonKey, {
      body: new TextEncoder().encode(
        JSON.stringify({
          transcript: {
            provider: "gemini",
            model: "gemini-transcribe-1",
            text: "Topic one body.\n\nTopic two body.",
            sections: [
              { title: "Topic One", text: "Topic one body." },
              { title: "Topic Two", text: "Topic two body.\n\nSecond paragraph." },
            ],
          },
        }),
      ),
      contentType: "application/json",
      customMetadata: {},
      uploaded: new Date(),
    });

    const secUrl = await buildSignedForwardUrl({
      baseUrl: "https://dock.example.com",
      transcriptJsonKey: jsonKey,
      section: "1",
      targetId: "beta",
      secret: env.DOWNLOAD_SIGNING_SECRET,
      ttlSeconds: 3600,
      badgeWidth: 100,
    });

    // HEAD must never trigger forwarding
    const headRes = await handleRequest(new Request(secUrl, { method: "HEAD" }), env, { smtpDialer: dialer });
    expect(headRes.status).toBe(404);
    expect(smtpSent).toHaveLength(0);

    // GET forwards section 1 cleanly
    const secRes = await handleRequest(new Request(secUrl), env, { smtpDialer: dialer });
    expect(secRes.status).toBe(200);
    expect(secRes.headers.get("Content-Type")).toBe("image/png");
    expect(secRes.headers.get("Cache-Control")).toContain("no-store");
    const pngBytes = new Uint8Array(await secRes.arrayBuffer());
    expect(Array.from(pngBytes.subarray(0, 4))).toEqual([137, 80, 78, 71]);

    expect(smtpSent).toHaveLength(1);
    expect(smtpSent[0]!.mailFrom).toBe("MAIL FROM:<louis@workspace.example>");
    expect(smtpSent[0]!.rcptTo).toBe("RCPT TO:<beta@workspace.example>");
    expect(smtpSent[0]!.data).toContain("Subject: Topic Two\r\n");
    expect(smtpSent[0]!.data).toContain("Content-Type: text/plain; charset=utf-8");
    expect(smtpSent[0]!.data).not.toContain("text/html");
    const bodyB64 = smtpSent[0]!.data.split("\r\n\r\n")[1]!.replace(/\s+/g, "");
    expect(atob(bodyB64)).toBe("Topic two body.\n\nSecond paragraph.");

    // GET section=all forwards full note
    const allUrl = await buildSignedForwardUrl({
      baseUrl: "https://dock.example.com",
      transcriptJsonKey: jsonKey,
      section: "all",
      targetId: "alpha",
      secret: env.DOWNLOAD_SIGNING_SECRET,
      ttlSeconds: 3600,
    });
    const allRes = await handleRequest(new Request(allUrl), env, { smtpDialer: dialer });
    expect(allRes.status).toBe(200);
    expect(smtpSent).toHaveLength(2);
    expect(smtpSent[1]!.rcptTo).toBe("RCPT TO:<alpha@workspace.example>");
    const allB64 = smtpSent[1]!.data.split("\r\n\r\n")[1]!.replace(/\s+/g, "");
    expect(atob(allB64)).toBe("Topic One\n\nTopic one body.\n\n---\n\nTopic Two\n\nTopic two body.\n\nSecond paragraph.");
  });

  it("rejects invalid signatures with 403 and returns PNG error badges for expired links or SMTP failures", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env, store } = createMockEnv({
      EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_USER: "dock@example.com",
      SMTP_PASS: "app-pass",
      FORWARD_EMAIL_FROM: "louis@workspace.example",
      FORWARD_TARGETS: "Alpha=alpha@workspace.example",
    });

    const jsonKey = "transcripts/2026-12-22/plaud_1700000100.json";
    store.set(jsonKey, {
      body: new TextEncoder().encode(
        JSON.stringify({
          transcript: {
            provider: "gemini",
            model: "gemini-transcribe-1",
            text: "Body text.",
            sections: [{ title: "Only Topic", text: "Body text." }],
          },
        }),
      ),
      contentType: "application/json",
      customMetadata: {},
      uploaded: new Date(),
    });

    // 1. Invalid signature -> 403 JSON
    const badRes = await handleRequest(
      new Request(
        `https://dock.example.com/forward-badge.png?key=${encodeURIComponent(jsonKey)}&section=0&target=alpha&exp=9999999999&sig=${"a".repeat(64)}`,
      ),
      env,
    );
    expect(badRes.status).toBe(403);

    // 2. Expired link (valid signature, old exp) -> 200 PNG error badge
    const expiredUrl = await buildSignedForwardUrl({
      baseUrl: "https://dock.example.com",
      transcriptJsonKey: jsonKey,
      section: "0",
      targetId: "alpha",
      secret: env.DOWNLOAD_SIGNING_SECRET,
      ttlSeconds: 60,
      nowUnixSec: 1_000_000_000,
    });
    const expRes = await handleRequest(new Request(expiredUrl), env);
    expect(expRes.status).toBe(200);
    expect(expRes.headers.get("Content-Type")).toBe("image/png");

    // 3. SMTP failure -> 200 PNG error badge (no unhandled throw)
    const validUrl = await buildSignedForwardUrl({
      baseUrl: "https://dock.example.com",
      transcriptJsonKey: jsonKey,
      section: "0",
      targetId: "alpha",
      secret: env.DOWNLOAD_SIGNING_SECRET,
      ttlSeconds: 3600,
    });
    const failingDialer: SmtpDialer = () => {
      throw new Error("simulated smtp outage");
    };
    const failRes = await handleRequest(new Request(validUrl), env, { smtpDialer: failingDialer });
    expect(failRes.status).toBe(200);
    expect(failRes.headers.get("Content-Type")).toBe("image/png");
    expect(errSpy).toHaveBeenCalled();
  });

  it("returns the PNG badge immediately and finishes SMTP asynchronously via ctx.waitUntil", async () => {
    let releaseSmtp!: () => void;
    const smtpGate = new Promise<void>((resolve) => {
      releaseSmtp = resolve;
    });
    let smtpCompleted = false;

    const delayedDialer: SmtpDialer = async () => {
      await smtpGate;
      const { socket } = createScriptedSmtpSocket((line, send) => {
        if (line.startsWith("__DATA__:")) {
          smtpCompleted = true;
          send("250 2.0.0 Ok\r\n");
          return;
        }
        if (line.startsWith("EHLO ")) send("250-smtp.example.com\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN ")) send("235 Ok\r\n");
        else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) send("250 Ok\r\n");
        else if (line === "DATA") send("354 Go ahead\r\n");
        else if (line === "QUIT") send("221 Bye\r\n");
      }, "220 smtp.example.com ESMTP ready\r\n");
      return socket;
    };

    const { env, store } = createMockEnv({
      EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_USER: "dock@example.com",
      SMTP_PASS: "app-pass",
      FORWARD_EMAIL_FROM: "louis@workspace.example",
      FORWARD_TARGETS: "Alpha=alpha@workspace.example",
    });

    const jsonKey = "transcripts/2026-12-22/plaud_1700000101.json";
    store.set(jsonKey, {
      body: new TextEncoder().encode(
        JSON.stringify({
          transcript: {
            provider: "gemini",
            model: "gemini-transcribe-1",
            text: "Async forward test.",
            sections: [{ title: "Async Topic", text: "Async forward test." }],
          },
        }),
      ),
      contentType: "application/json",
      customMetadata: {},
      uploaded: new Date(),
    });

    const url = await buildSignedForwardUrl({
      baseUrl: "https://dock.example.com",
      transcriptJsonKey: jsonKey,
      section: "0",
      targetId: "alpha",
      secret: env.DOWNLOAD_SIGNING_SECRET,
      ttlSeconds: 3600,
    });

    const waitUntilPromises: Promise<unknown>[] = [];
    const res = await handleRequest(new Request(url), env, {
      smtpDialer: delayedDialer,
      ctx: {
        waitUntil(p) {
          waitUntilPromises.push(p);
        },
      },
    });

    // Badge returned immediately BEFORE SMTP finished
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(smtpCompleted).toBe(false);
    expect(waitUntilPromises).toHaveLength(1);

    // Release SMTP and verify waitUntil promise completes delivery cleanly
    releaseSmtp();
    await Promise.all(waitUntilPromises);
    expect(smtpCompleted).toBe(true);
  });
});
