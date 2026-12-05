//! Pluggable speech-to-text transcription:
//! - `workers-ai-whisper` (default): Cloudflare Workers AI `@cf/openai/whisper-large-v3-turbo`
//! - `workers-ai-nova3`: Cloudflare Workers AI `@cf/deepgram/nova-3`
//! - `parakeet`: External OpenAI-compatible transcription API (e.g., Modal/self-hosted NVIDIA Parakeet)

import type { Env, SttProvider, TranscriptionResult } from "./types";

const MAX_WHISPER_BYTES = 24 * 1024 * 1024;

export function resolveSttProvider(env: Env): SttProvider {
  const raw = (env.STT_PROVIDER ?? "workers-ai-whisper").trim().toLowerCase();
  if (raw === "parakeet") return "parakeet";
  if (raw === "workers-ai-nova3" || raw === "nova-3") return "workers-ai-nova3";
  return "workers-ai-whisper";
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

export async function transcribeAudio(
  env: Env,
  audioBytes: Uint8Array,
  filename: string,
  contentType: string,
): Promise<TranscriptionResult> {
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
  const model = env.WHISPER_MODEL ?? "@cf/openai/whisper-large-v3-turbo";
  const base64Audio = uint8ToBase64(audioBytes);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const response = (await (env.AI as any).run(model, {
    audio: base64Audio,
  })) as { text?: string; transcription_info?: { language?: string; duration?: number } };

  const text = (response?.text ?? "").trim();
  return {
    provider: "workers-ai-whisper",
    model,
    text,
    language: response?.transcription_info?.language,
    durationSec: response?.transcription_info?.duration,
  };
}

async function transcribeWithWorkersAiNova3(
  env: Env,
  audioBytes: Uint8Array,
  contentType: string,
): Promise<TranscriptionResult> {
  const model = env.NOVA3_MODEL ?? "@cf/deepgram/nova-3";
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(audioBytes);
      controller.close();
    },
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const response = (await (env.AI as any).run(model, {
    audio: {
      body: stream,
      contentType: contentType || "audio/ogg",
    },
    smart_format: true,
    detect_language: true,
  })) as {
    results?: {
      channels?: Array<{
        detected_language?: string;
        alternatives?: Array<{ transcript?: string }>;
      }>;
    };
    metadata?: { duration?: number };
    text?: string;
  };

  const altText = response?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
  const text = (altText ?? response?.text ?? "").trim();
  return {
    provider: "workers-ai-nova3",
    model,
    text,
    language: response?.results?.channels?.[0]?.detected_language,
    durationSec: response?.metadata?.duration,
  };
}

async function transcribeWithParakeet(
  env: Env,
  audioBytes: Uint8Array,
  filename: string,
  contentType: string,
): Promise<TranscriptionResult> {
  const url = env.PARAKEET_API_URL;
  if (!url) {
    throw new Error("STT_PROVIDER is 'parakeet' but PARAKEET_API_URL secret is not configured");
  }
  const model = env.PARAKEET_MODEL ?? "nvidia/parakeet-tdt-0.6b-v2";

  const form = new FormData();
  const blob = new Blob([audioBytes], { type: contentType || "audio/ogg" });
  form.append("file", blob, filename);
  form.append("model", model);

  const headers: Record<string, string> = {};
  if (env.PARAKEET_API_KEY) {
    headers.Authorization = `Bearer ${env.PARAKEET_API_KEY}`;
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: form,
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Parakeet API error (${res.status}): ${errBody.slice(0, 300)}`);
  }

  const data = (await res.json()) as { text?: string; language?: string; duration?: number };
  return {
    provider: "parakeet",
    model,
    text: (data.text ?? "").trim(),
    language: data.language,
    durationSec: data.duration,
  };
}
