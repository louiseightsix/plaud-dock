//! Pluggable speech-to-text transcription:
//! - `workers-ai-whisper` (default): Cloudflare Workers AI `@cf/openai/whisper-large-v3-turbo`
//! - `workers-ai-nova3`: Cloudflare Workers AI `@cf/deepgram/nova-3`
//! - `parakeet`: External OpenAI-compatible transcription API (e.g., Modal/self-hosted NVIDIA Parakeet)

import type { Env, SttProvider, TranscriptionResult, TranscriptionSegment } from "./types";

const MAX_WHISPER_BYTES = 24 * 1024 * 1024;
const PARAKEET_TIMEOUT_MS = 180_000;

export function resolveSttProvider(env: Env): SttProvider {
  const raw = (env.STT_PROVIDER ?? "workers-ai-whisper").trim().toLowerCase();
  if (raw === "parakeet") return "parakeet";
  if (raw === "workers-ai-nova3" || raw === "nova-3" || raw === "nova3") return "workers-ai-nova3";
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

export async function transcribeAudio(
  env: Env,
  audioBytes: Uint8Array,
  filename: string,
  contentType: string,
): Promise<TranscriptionResult> {
  if (audioBytes.byteLength === 0) {
    throw new Error("Cannot transcribe empty audio payload (0 bytes)");
  }

  const provider = resolveSttProvider(env);

  if (provider === "parakeet") {
    return transcribeWithParakeet(env, audioBytes, filename, contentType);
  }
  if (provider === "workers-ai-nova3") {
    return transcribeWithWorkersAiNova3(env, audioBytes, contentType);
  }
  return transcribeWithWorkersAiWhisper(env, audioBytes);
}

async function transcribeWithWorkersAiWhisper(
  env: Env,
  audioBytes: Uint8Array,
): Promise<TranscriptionResult> {
  if (audioBytes.byteLength > MAX_WHISPER_BYTES) {
    throw new Error(
      `Audio file (${audioBytes.byteLength} bytes) exceeds ~24 MB Workers AI Whisper limit; switch STT_PROVIDER to workers-ai-nova3 or parakeet, or enable chunking.`,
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
