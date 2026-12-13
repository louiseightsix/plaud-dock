//! Pluggable speech-to-text transcription:
//! - `gemini` (default): Google Gemini `gemini-transcribe-1` via streaming Files API + async Interactions API (up to 8 hours)
//! - `workers-ai-whisper`: Cloudflare Workers AI `@cf/openai/whisper-large-v3-turbo`
//! - `workers-ai-nova3`: Cloudflare Workers AI `@cf/deepgram/nova-3`
//! - `parakeet`: External OpenAI-compatible transcription API (e.g., Modal/self-hosted NVIDIA Parakeet)

import type { Env, SttProvider, TranscriptionResult, TranscriptionSegment } from "./types";

const MAX_WHISPER_BYTES = 24 * 1024 * 1024;
const PARAKEET_TIMEOUT_MS = 180_000;
const GEMINI_HTTP_TIMEOUT_MS = 300_000;
const GEMINI_MAX_DIARIZATION_SEC = 15 * 60;

// Adaptive poll schedule: fast for short voice notes (1.5–4s), gentle for multi-hour recordings
// (<45 total polls over ~16 minutes, staying safely below Cloudflare's 50-subrequest Free-tier limit).
const DEFAULT_GEMINI_POLL_DELAYS_MS: readonly number[] = [
  1_500,
  2_500,
  4_000,
  6_000,
  10_000,
  ...Array.from({ length: 10 }, () => 15_000),
  ...Array.from({ length: 28 }, () => 30_000),
];

export type AudioUploadInput =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "stream"; stream: ReadableStream<Uint8Array>; sizeBytes: number };

export interface TranscribeOptions {
  durationSec?: number;
  pollDelaysMs?: readonly number[];
}

export function resolveSttProvider(env: Env): SttProvider {
  const raw = env.STT_PROVIDER?.trim().toLowerCase();
  if (raw === "gemini" || raw === "gemini-transcribe" || raw === "gemini-transcribe-1") {
    return "gemini";
  }
  if (raw === "parakeet") return "parakeet";
  if (raw === "workers-ai-nova3" || raw === "nova-3" || raw === "nova3") return "workers-ai-nova3";
  if (raw === "workers-ai-whisper" || raw === "whisper") return "workers-ai-whisper";
  if (!raw && env.GEMINI_API_KEY?.trim()) return "gemini";
  return "workers-ai-whisper";
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function uint8ToBase64(bytes: Uint8Array): string {
  // Chunked conversion avoids call-stack limits on multi-MB audio buffers.
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

function normalizeLanguage(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeMimeType(contentType?: string): string {
  const base = (contentType || "audio/ogg").split(";")[0]?.trim().toLowerCase();
  return base || "audio/ogg";
}

function parseCsvList(raw?: string, maxItems = 1000): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, maxItems);
}

function parseSecondsOffset(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/s$/i, "");
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

async function materializeBytes(input: AudioUploadInput): Promise<Uint8Array> {
  if (input.kind === "bytes") return input.bytes;
  return new Uint8Array(await new Response(input.stream).arrayBuffer());
}

export async function transcribeAudio(
  env: Env,
  audioBytes: Uint8Array,
  filename: string,
  contentType: string,
  options?: TranscribeOptions,
): Promise<TranscriptionResult> {
  return transcribeAudioInput(
    env,
    { kind: "bytes", bytes: audioBytes },
    filename,
    contentType,
    options,
  );
}

export async function transcribeAudioInput(
  env: Env,
  input: AudioUploadInput,
  filename: string,
  contentType: string,
  options?: TranscribeOptions,
): Promise<TranscriptionResult> {
  const sizeBytes = input.kind === "bytes" ? input.bytes.byteLength : input.sizeBytes;
  if (sizeBytes <= 0) {
    throw new Error("Cannot transcribe empty audio payload (0 bytes)");
  }

  const provider = resolveSttProvider(env);

  if (provider === "gemini") {
    return transcribeWithGemini(env, input, filename, contentType, options);
  }

  const audioBytes = await materializeBytes(input);
  if (provider === "parakeet") {
    return transcribeWithParakeet(env, audioBytes, filename, contentType);
  }
  if (provider === "workers-ai-nova3") {
    return transcribeWithWorkersAiNova3(env, audioBytes, contentType);
  }
  return transcribeWithWorkersAiWhisper(env, audioBytes);
}

interface GeminiFileResource {
  name?: string;
  uri?: string;
  mimeType?: string;
  state?: string;
  error?: { message?: string };
}

interface GeminiWordAnnotation {
  type?: string;
  text?: string;
  speaker?: string;
  language_code?: string;
  start_offset?: string;
  end_offset?: string;
}

interface GeminiInteractionResponse {
  id?: string;
  status?: string;
  output_text?: string;
  error?: { message?: string; code?: string | number };
  outputs?: Array<{ type?: string; text?: string }>;
  steps?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      text?: string;
      annotations?: GeminiWordAnnotation[];
    }>;
  }>;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractGeminiTranscript(data: GeminiInteractionResponse): {
  text: string;
  language?: string;
  segments?: TranscriptionSegment[];
} {
  const textParts: string[] = [];
  const wordAnnotations: GeminiWordAnnotation[] = [];

  for (const step of data.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const part of step.content ?? []) {
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        textParts.push(part.text.trim());
      }
      for (const ann of part.annotations ?? []) {
        if (ann.type === "word_info") {
          wordAnnotations.push(ann);
        }
      }
    }
  }

  if (textParts.length === 0) {
    for (const out of data.outputs ?? []) {
      if (out.type === "text" && typeof out.text === "string" && out.text.trim()) {
        textParts.push(out.text.trim());
      }
    }
  }

  if (textParts.length === 0 && typeof data.output_text === "string" && data.output_text.trim()) {
    textParts.push(data.output_text.trim());
  }

  let detectedLanguage: string | undefined;
  for (const ann of wordAnnotations) {
    if (ann.language_code?.trim()) {
      detectedLanguage = ann.language_code.trim();
      break;
    }
  }

  const segments: TranscriptionSegment[] = [];
  for (const ann of wordAnnotations) {
    const wordText = ann.text?.trim();
    if (!wordText) continue;
    const start = parseSecondsOffset(ann.start_offset);
    const end = parseSecondsOffset(ann.end_offset);
    const prefix = ann.speaker ? `[${ann.speaker}] ` : "";
    const prev = segments[segments.length - 1];
    if (
      prev &&
      ann.speaker &&
      prev.text.startsWith(`[${ann.speaker}] `) &&
      start === undefined &&
      end === undefined
    ) {
      prev.text = `${prev.text} ${wordText}`;
    } else {
      segments.push({
        ...(start !== undefined ? { start } : {}),
        ...(end !== undefined ? { end } : {}),
        text: `${prefix}${wordText}`,
      });
    }
  }

  return {
    text: textParts.join("\n\n").trim(),
    language: detectedLanguage,
    ...(segments.length > 0 ? { segments } : {}),
  };
}

async function transcribeWithGemini(
  env: Env,
  input: AudioUploadInput,
  filename: string,
  contentType: string,
  options?: TranscribeOptions,
): Promise<TranscriptionResult> {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("STT_PROVIDER is 'gemini' but GEMINI_API_KEY secret is not configured");
  }

  const baseUrl = (
    env.GEMINI_API_BASE_URL?.trim() || "https://generativelanguage.googleapis.com"
  ).replace(/\/+$/, "");
  const model = env.GEMINI_MODEL?.trim() || "gemini-transcribe-1";
  const mimeType = normalizeMimeType(contentType);
  const sizeBytes = input.kind === "bytes" ? input.bytes.byteLength : input.sizeBytes;
  const pollDelays = options?.pollDelaysMs ?? DEFAULT_GEMINI_POLL_DELAYS_MS;

  // 1. Initiate Gemini Files API resumable upload session.
  const startRes = await fetch(`${baseUrl}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(sizeBytes),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: filename } }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!startRes.ok) {
    const errBody = await startRes.text();
    throw new Error(`Gemini Files upload start error (${startRes.status}): ${errBody.slice(0, 300)}`);
  }

  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw new Error("Gemini Files upload start response missing x-goog-upload-url header");
  }

  // 2. Stream raw audio bytes straight to Gemini Files API without base64 or RAM buffering.
  const uploadBody: BodyInit = input.kind === "bytes" ? input.bytes : input.stream;
  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": String(sizeBytes),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: uploadBody,
    signal: AbortSignal.timeout(GEMINI_HTTP_TIMEOUT_MS),
  });

  if (!uploadRes.ok) {
    const errBody = await uploadRes.text();
    throw new Error(`Gemini Files upload finalize error (${uploadRes.status}): ${errBody.slice(0, 300)}`);
  }

  const uploadJson = (await uploadRes.json()) as { file?: GeminiFileResource } & GeminiFileResource;
  let fileInfo: GeminiFileResource = uploadJson.file ?? uploadJson;
  const fileName = fileInfo.name;
  const fileUri = fileInfo.uri;

  if (!fileUri) {
    throw new Error("Gemini Files upload response did not include a file URI");
  }

  try {
    // 3. Wait for temporary file state to become ACTIVE if Google marks it PROCESSING.
    for (let i = 0; fileInfo.state && fileInfo.state !== "ACTIVE" && i < 10; i++) {
      if (fileInfo.state === "FAILED") {
        throw new Error(
          `Gemini file processing failed: ${fileInfo.error?.message ?? "unknown file error"}`,
        );
      }
      if (!fileName) break;
      await sleepMs(pollDelays[Math.min(i, pollDelays.length - 1)] ?? 2_000);
      const filePath = fileName.startsWith("files/") ? fileName : `files/${fileName}`;
      const metaRes = await fetch(`${baseUrl}/v1beta/${filePath}`, {
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(30_000),
      });
      if (!metaRes.ok) {
        const errBody = await metaRes.text();
        throw new Error(`Gemini file status error (${metaRes.status}): ${errBody.slice(0, 300)}`);
      }
      const metaJson = (await metaRes.json()) as { file?: GeminiFileResource } & GeminiFileResource;
      fileInfo = metaJson.file ?? metaJson;
    }

    if (fileInfo.state === "FAILED") {
      throw new Error(
        `Gemini file processing failed: ${fileInfo.error?.message ?? "unknown file error"}`,
      );
    }

    // 4. Create background Interaction so multi-hour recordings (up to 8 hours) never hit HTTP timeouts.
    const languageCodes = parseCsvList(env.STT_LANGUAGE, 16);
    const customVocabulary = parseCsvList(env.GEMINI_CUSTOM_VOCABULARY, 1000);
    const isTranscribeModel = model.toLowerCase().includes("transcribe");

    let interactionRequest: Record<string, unknown>;
    if (isTranscribeModel) {
      const rawMode = (env.GEMINI_TRANSCRIBE_MODE ?? "smart").trim().toLowerCase();
      const diarizeRequested = (env.GEMINI_DIARIZATION ?? "false").trim().toLowerCase() === "true";
      const canDiarize =
        diarizeRequested &&
        (options?.durationSec === undefined || options.durationSec <= GEMINI_MAX_DIARIZATION_SEC);

      const mode: unknown =
        rawMode === "verbatim" || canDiarize
          ? {
              type: "verbatim",
              ...(canDiarize ? { diarization_mode: "speaker" } : {}),
            }
          : "smart";

      const transcriptionConfig: Record<string, unknown> = {
        mode,
        ...(languageCodes.length > 0 ? { language_codes: languageCodes } : {}),
        ...(customVocabulary.length > 0 && !canDiarize
          ? { custom_vocabulary: customVocabulary }
          : {}),
      };

      interactionRequest = {
        model,
        background: true,
        input: [{ type: "audio", uri: fileUri, mime_type: mimeType }],
        generation_config: { transcription_config: transcriptionConfig },
      };
    } else {
      const langHint = languageCodes.length > 0 ? ` Language hint: ${languageCodes.join(", ")}.` : "";
      interactionRequest = {
        model,
        background: true,
        input: [
          {
            type: "text",
            text: `Transcribe this audio recording accurately and completely. Format into clean, readable paragraphs and output only the transcript text without commentary.${langHint}`,
          },
          { type: "audio", uri: fileUri, mime_type: mimeType },
        ],
      };
    }

    const createRes = await fetch(`${baseUrl}/v1beta/interactions`, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(interactionRequest),
      signal: AbortSignal.timeout(GEMINI_HTTP_TIMEOUT_MS),
    });

    if (!createRes.ok) {
      const errBody = await createRes.text();
      throw new Error(`Gemini Interactions API error (${createRes.status}): ${errBody.slice(0, 300)}`);
    }

    let interaction = (await createRes.json()) as GeminiInteractionResponse;

    // 5. Poll background Interaction until completed (or failed).
    if (interaction.status && interaction.status !== "completed") {
      if (interaction.status === "failed" || interaction.status === "cancelled") {
        throw new Error(
          `Gemini transcription ${interaction.status}: ${interaction.error?.message ?? "unknown error"}`,
        );
      }
      if (!interaction.id) {
        throw new Error(
          `Gemini Interaction in status '${interaction.status}' did not include an interaction id`,
        );
      }

      const idPath = interaction.id.startsWith("interactions/")
        ? interaction.id
        : `interactions/${interaction.id}`;

      for (const delayMs of pollDelays) {
        await sleepMs(delayMs);
        const pollRes = await fetch(`${baseUrl}/v1beta/${idPath}`, {
          headers: { "x-goog-api-key": apiKey },
          signal: AbortSignal.timeout(60_000),
        });
        if (!pollRes.ok) {
          const errBody = await pollRes.text();
          throw new Error(
            `Gemini Interaction poll error (${pollRes.status}): ${errBody.slice(0, 300)}`,
          );
        }
        interaction = (await pollRes.json()) as GeminiInteractionResponse;
        if (interaction.status === "completed") {
          break;
        }
        if (interaction.status === "failed" || interaction.status === "cancelled") {
          throw new Error(
            `Gemini transcription ${interaction.status}: ${interaction.error?.message ?? "unknown error"}`,
          );
        }
      }

      if (interaction.status !== "completed") {
        throw new Error(
          `Gemini transcription timed out while still in status '${interaction.status ?? "unknown"}'`,
        );
      }
    }

    const extracted = extractGeminiTranscript(interaction);
    return {
      provider: "gemini",
      model,
      text: extracted.text,
      language: extracted.language ?? languageCodes[0],
      durationSec: options?.durationSec,
      wordCount: countWords(extracted.text),
      ...(extracted.segments ? { segments: extracted.segments } : {}),
    };
  } finally {
    // 6. Immediately delete the temporary file from Google's 48h Files API storage.
    if (fileName) {
      const filePath = fileName.startsWith("files/") ? fileName : `files/${fileName}`;
      await fetch(`${baseUrl}/v1beta/${filePath}`, {
        method: "DELETE",
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(30_000),
      }).catch(() => {});
    }
  }
}

async function transcribeWithWorkersAiWhisper(
  env: Env,
  audioBytes: Uint8Array,
): Promise<TranscriptionResult> {
  if (audioBytes.byteLength > MAX_WHISPER_BYTES) {
    throw new Error(
      `Audio file (${audioBytes.byteLength} bytes) exceeds ~24 MB Workers AI Whisper limit; switch STT_PROVIDER to gemini, workers-ai-nova3, or parakeet.`,
    );
  }

  const model = env.WHISPER_MODEL?.trim() || "@cf/openai/whisper-large-v3-turbo";
  const language = normalizeLanguage(env.STT_LANGUAGE);
  const isTurbo = model.includes("whisper-large-v3-turbo");

  const input: Record<string, unknown> = isTurbo
    ? {
        audio: uint8ToBase64(audioBytes),
        task: "transcribe",
        vad_filter: true,
        ...(language ? { language } : {}),
      }
    : {
        audio: Array.from(audioBytes),
      };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const response = (await (env.AI as any).run(model, input)) as {
    text?: string;
    word_count?: number;
    transcription_info?: { language?: string; duration?: number };
    segments?: Array<{ start?: number; end?: number; text?: string }>;
  };

  const text = (response?.text ?? "").trim();
  const segments: TranscriptionSegment[] | undefined = response?.segments
    ?.filter((seg): seg is { start?: number; end?: number; text: string } =>
      typeof seg?.text === "string" && seg.text.trim().length > 0,
    )
    .map((seg) => ({
      start: seg.start,
      end: seg.end,
      text: seg.text.trim(),
    }));

  return {
    provider: "workers-ai-whisper",
    model,
    text,
    language: response?.transcription_info?.language ?? language,
    durationSec: response?.transcription_info?.duration,
    wordCount: response?.word_count ?? countWords(text),
    ...(segments && segments.length > 0 ? { segments } : {}),
  };
}

async function transcribeWithWorkersAiNova3(
  env: Env,
  audioBytes: Uint8Array,
  contentType: string,
): Promise<TranscriptionResult> {
  const model = env.NOVA3_MODEL?.trim() || "@cf/deepgram/nova-3";
  const language = normalizeLanguage(env.STT_LANGUAGE);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(audioBytes);
      controller.close();
    },
  });

  const input: Record<string, unknown> = {
    audio: {
      body: stream,
      contentType: contentType || "audio/ogg",
    },
    smart_format: true,
    punctuate: true,
    paragraphs: true,
    mip_opt_out: true,
    ...(language ? { language } : { detect_language: true }),
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const response = (await (env.AI as any).run(model, input)) as {
    results?: {
      channels?: Array<{
        detected_language?: string;
        alternatives?: Array<{
          transcript?: string;
          paragraphs?: { transcript?: string };
        }>;
      }>;
    };
    metadata?: { duration?: number };
    text?: string;
  };

  const firstChannel = response?.results?.channels?.[0];
  const firstAlt = firstChannel?.alternatives?.[0];
  const text = (firstAlt?.paragraphs?.transcript ?? firstAlt?.transcript ?? response?.text ?? "").trim();

  return {
    provider: "workers-ai-nova3",
    model,
    text,
    language: firstChannel?.detected_language ?? language,
    durationSec: response?.metadata?.duration,
    wordCount: countWords(text),
  };
}

async function transcribeWithParakeet(
  env: Env,
  audioBytes: Uint8Array,
  filename: string,
  contentType: string,
): Promise<TranscriptionResult> {
  const url = env.PARAKEET_API_URL?.trim();
  if (!url) {
    throw new Error("STT_PROVIDER is 'parakeet' but PARAKEET_API_URL secret is not configured");
  }

  const model = env.PARAKEET_MODEL?.trim() || "nvidia/parakeet-tdt-0.6b-v2";
  const language = normalizeLanguage(env.STT_LANGUAGE);

  const form = new FormData();
  const blob = new Blob([audioBytes], { type: contentType || "audio/ogg" });
  form.append("file", blob, filename);
  form.append("model", model);
  form.append("response_format", "verbose_json");
  if (language) {
    form.append("language", language);
  }

  const headers: Record<string, string> = {};
  if (env.PARAKEET_API_KEY) {
    headers.Authorization = `Bearer ${env.PARAKEET_API_KEY}`;
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: form,
    signal: AbortSignal.timeout(PARAKEET_TIMEOUT_MS),
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Parakeet API error (${res.status}): ${errBody.slice(0, 300)}`);
  }

  const data = (await res.json()) as {
    text?: string;
    language?: string;
    duration?: number;
    segments?: Array<{ start?: number; end?: number; text?: string }>;
  };

  const text = (data.text ?? "").trim();
  const segments: TranscriptionSegment[] | undefined = data.segments
    ?.filter((seg): seg is { start?: number; end?: number; text: string } =>
      typeof seg?.text === "string" && seg.text.trim().length > 0,
    )
    .map((seg) => ({
      start: seg.start,
      end: seg.end,
      text: seg.text.trim(),
    }));

  return {
    provider: "parakeet",
    model,
    text,
    language: data.language ?? language,
    durationSec: data.duration,
    wordCount: countWords(text),
    ...(segments && segments.length > 0 ? { segments } : {}),
  };
}
