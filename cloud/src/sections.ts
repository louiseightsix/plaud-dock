//! Semantic topic segmentation using Gemini (`gemini-helium` by default).
//! Splits transcripts strictly on topic changes while preserving wording and
//! generating concise section titles for digest headings and forwarded subjects.

import type { Env, TranscriptSection } from "./types";

const DEFAULT_SECTION_MODEL = "gemini-helium";
const SECTION_HTTP_TIMEOUT_MS = 60_000;

const SECTION_SYSTEM_PROMPT = [
  "You format voice-note transcripts into topic-based sections.",
  "Rules:",
  "1. Split into a new section ONLY when there is a clear semantic change of topic.",
  "   Ignore pauses or conversational transitions on the same topic. If the entire recording covers one topic, return exactly 1 section.",
  "2. Preserve the speaker's words, meaning, and all details faithfully. Do NOT summarize, omit, or heavily rewrite.",
  "3. Within longer sections, insert blank lines (\\n\\n) between natural paragraphs so the text reads cleanly.",
  "4. Give each section a concise, descriptive title (3-8 words, no trailing period, no markdown).",
  "5. Return valid JSON matching the requested schema.",
].join("\n");

const SECTION_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    sections: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          text: { type: "STRING" },
        },
        required: ["title", "text"],
      },
    },
  },
  required: ["sections"],
};

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  error?: { message?: string };
}

export interface SegmentTranscriptOptions {
  retryDelayMs?: number;
}

export interface SegmentTranscriptResult {
  sections: TranscriptSection[];
  model?: string;
}

export function resolveSectionModel(env: Env): string | null {
  const raw = env.GEMINI_SECTION_MODEL?.trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower === "off" || lower === "none" || lower === "disabled" || lower === "false") {
      return null;
    }
    return raw;
  }
  return DEFAULT_SECTION_MODEL;
}

function normalizeSectionTitle(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    .replace(/[.:\s]+$/, "")
    .trim();
  if (!cleaned) return `Section ${fallbackIndex + 1}`;
  return cleaned.length > 90 ? `${cleaned.slice(0, 89).trimEnd()}…` : cleaned;
}

function normalizeSectionText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseSectionsJson(rawText: string): TranscriptSection[] | null {
  let candidate = rawText.trim();
  // Strip accidental markdown code fences if present.
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(candidate);
  if (fenced?.[1]) {
    candidate = fenced[1].trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { sections?: unknown }).sections)
      ? (parsed as { sections: unknown[] }).sections
      : null;

  if (!rawList || rawList.length === 0) return null;

  const sections: TranscriptSection[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const rawTitle = typeof (item as { title?: unknown }).title === "string" ? (item as { title: string }).title : "";
    const rawBody = typeof (item as { text?: unknown }).text === "string" ? (item as { text: string }).text : "";
    const text = normalizeSectionText(rawBody);
    if (!text) continue;
    sections.push({
      title: normalizeSectionTitle(rawTitle, sections.length),
      text,
    });
  }

  return sections.length > 0 ? sections : null;
}

async function callGeminiSegmentation(
  baseUrl: string,
  apiKey: string,
  model: string,
  transcriptText: string,
): Promise<TranscriptSection[]> {
  const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: SECTION_SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: transcriptText }],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: SECTION_RESPONSE_SCHEMA,
      },
    }),
    signal: AbortSignal.timeout(SECTION_HTTP_TIMEOUT_MS),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Gemini sectioning error (${res.status}): ${errBody.slice(0, 300)}`);
  }

  const data = (await res.json()) as GeminiGenerateContentResponse;
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const rawOutput = parts
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("")
    .trim();

  if (!rawOutput) {
    throw new Error("Gemini sectioning returned empty output");
  }

  const sections = parseSectionsJson(rawOutput);
  if (!sections) {
    throw new Error(`Gemini sectioning returned invalid JSON payload: ${rawOutput.slice(0, 200)}`);
  }

  return sections;
}

/**
 * Segment a transcript into semantic topic sections using Gemini (`gemini-helium`).
 * Never throws: falls back to an empty list on missing key, disabled setting, or API failure
 * so email delivery is never blocked.
 */
export async function segmentTranscriptWithGemini(
  env: Env,
  transcriptText: string,
  options?: SegmentTranscriptOptions,
): Promise<SegmentTranscriptResult | null> {
  const trimmed = transcriptText.trim();
  if (!trimmed) return null;

  const model = resolveSectionModel(env);
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!model || !apiKey) return null;

  const baseUrl = (
    env.GEMINI_API_BASE_URL?.trim() || "https://generativelanguage.googleapis.com"
  ).replace(/\/+$/, "");
  const retryDelayMs = options?.retryDelayMs ?? 800;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const sections = await callGeminiSegmentation(baseUrl, apiKey, model, trimmed);
      return { sections, model };
    } catch (err) {
      if (attempt === 0) {
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
        continue;
      }
      console.warn(
        "Gemini topic segmentation failed; falling back to single-block transcript:",
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  return null;
}
