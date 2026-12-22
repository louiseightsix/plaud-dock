//! Testable transcription workflow pipeline (decoupled from `cloudflare:workers` runtime imports).

import {
  badgeWidthForLabel,
  parseForwardTargets,
  renderTranscriptEmail,
  sendTranscriptEmail,
  type ForwardButtonsConfig,
} from "./email";
import { inspectOggOpus, inspectOggOpusFromR2, type OggOpusInfo } from "./ogg";
import { segmentTranscriptWithGemini } from "./sections";
import { buildSignedForwardUrl, buildSignedRecordingUrl } from "./signing";
import { countWords, resolveSttProvider, transcribeAudio, transcribeAudioInput } from "./transcribe";
import type {
  Env,
  TranscribeJobParams,
  TranscriptionResult,
  WorkflowRunSummary,
} from "./types";

export interface StepRunner {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(
    name: string,
    config: {
      retries?: { limit: number; delay: string | number; backoff?: "constant" | "linear" | "exponential" };
      timeout?: string | number;
    },
    callback: () => Promise<T>,
  ): Promise<T>;
}

export function transcriptKeysForRecording(r2Key: string): {
  baseKey: string;
  textKey: string;
  jsonKey: string;
} {
  const baseKey = r2Key.replace(/^recordings\//, "transcripts/").replace(/\.[^.]+$/, "");
  return {
    baseKey,
    textKey: `${baseKey}.txt`,
    jsonKey: `${baseKey}.json`,
  };
}

export async function runTranscriptionPipeline(
  env: Env,
  job: TranscribeJobParams,
  instanceId: string,
  step: StepRunner,
): Promise<WorkflowRunSummary> {
  const keys = transcriptKeysForRecording(job.r2Key);

  // Step 1: Fetch recording from private R2, inspect Ogg duration, transcribe, and persist transcript to R2.
  const transcript: TranscriptionResult = await step.do(
    "transcribe-recording",
    {
      retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
      timeout: "30 minutes",
    },
    async () => {
      const filename = job.r2Key.split("/").pop() ?? `plaud_${job.sessionId}.ogg`;
      const provider = resolveSttProvider(env);

      let oggInfo: OggOpusInfo;
      let result: TranscriptionResult;

      if (provider === "gemini") {
        // Stream R2 -> Gemini Files API without loading multi-hour recordings into Worker RAM.
        const head = await env.RECORDINGS.head(job.r2Key);
        if (!head) {
          throw new Error(`Recording not found in R2: ${job.r2Key}`);
        }
        oggInfo = await inspectOggOpusFromR2(env.RECORDINGS, job.r2Key, head.size);
        const obj = await env.RECORDINGS.get(job.r2Key);
        if (!obj || !obj.body) {
          throw new Error(`Recording not found in R2: ${job.r2Key}`);
        }
        result = await transcribeAudioInput(
          env,
          { kind: "stream", stream: obj.body, sizeBytes: obj.size },
          filename,
          job.contentType,
          { durationSec: job.durationSec ?? oggInfo.durationSec },
        );
      } else {
        const obj = await env.RECORDINGS.get(job.r2Key);
        if (!obj) {
          throw new Error(`Recording not found in R2: ${job.r2Key}`);
        }
        const audioBytes = new Uint8Array(await obj.arrayBuffer());
        oggInfo = inspectOggOpus(audioBytes);
        result = await transcribeAudio(env, audioBytes, filename, job.contentType, {
          durationSec: job.durationSec ?? oggInfo.durationSec,
        });
      }

      const resolvedDuration = result.durationSec ?? job.durationSec ?? oggInfo.durationSec;
      const segmented = await segmentTranscriptWithGemini(env, result.text);
      const enriched: TranscriptionResult = {
        ...result,
        durationSec: resolvedDuration,
        wordCount: result.wordCount ?? countWords(result.text),
        ...(segmented ? { sections: segmented.sections, sectionModel: segmented.model } : {}),
      };

      const completedAtIso = new Date().toISOString();
      await env.RECORDINGS.put(keys.textKey, enriched.text, {
        httpMetadata: { contentType: "text/plain; charset=utf-8" },
        customMetadata: {
          sessionId: job.sessionId,
          provider: enriched.provider,
          model: enriched.model,
          completedAtIso,
        },
      });
      await env.RECORDINGS.put(
        keys.jsonKey,
        JSON.stringify(
          {
            job: { ...job, durationSec: resolvedDuration },
            ogg: oggInfo.valid ? oggInfo : undefined,
            transcript: enriched,
            workflowInstanceId: instanceId,
            completedAtIso,
          },
          null,
          2,
        ),
        {
          httpMetadata: { contentType: "application/json; charset=utf-8" },
          customMetadata: {
            sessionId: job.sessionId,
            provider: enriched.provider,
            model: enriched.model,
            completedAtIso,
          },
        },
      );

      return enriched;
    },
  );

  const ttlSeconds = Number(env.SIGNED_URL_TTL_SECONDS ?? "604800") || 604800;
  const baseUrl = env.PUBLIC_BASE_URL?.trim() || "https://plaud-dock-worker.workers.dev";

  // Step 2: Generate private HMAC-signed Worker download URL for the R2 recording.
  const signedUrl = await step.do("sign-audio-link", async () => {
    return buildSignedRecordingUrl(baseUrl, job.r2Key, env.DOWNLOAD_SIGNING_SECRET, ttlSeconds);
  });

  // Step 3: Send transcript + private audio link email via Resend (unless explicitly disabled).
  const emailDisabled = (env.EMAIL_ENABLED ?? "true").trim().toLowerCase() === "false";
  let emailId: string | undefined;

  if (!emailDisabled) {
    const emailRes = await step.do(
      "send-email",
      {
        retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
        timeout: "30 seconds",
      },
      async () => {
        const ttlDays = Math.max(1, Math.round(ttlSeconds / 86400));
        const forwardTargets = parseForwardTargets(env.FORWARD_TARGETS);
        let forwardButtons: ForwardButtonsConfig | undefined;

        if (forwardTargets.length > 0 && env.DOWNLOAD_SIGNING_SECRET) {
          const forwardTtl = Number(env.FORWARD_URL_TTL_SECONDS ?? "2592000") || 2592000;
          const buildRow = async (sectionKey: string) =>
            Promise.all(
              forwardTargets.map(async (target) => {
                const width = badgeWidthForLabel(target.label);
                const badgeUrl = await buildSignedForwardUrl({
                  baseUrl,
                  transcriptJsonKey: keys.jsonKey,
                  section: sectionKey,
                  targetId: target.id,
                  secret: env.DOWNLOAD_SIGNING_SECRET,
                  ttlSeconds: forwardTtl,
                  badgeWidth: width,
                });
                return { label: target.label, badgeUrl, width };
              }),
            );

          const fullNote = await buildRow("all");
          const bySection =
            transcript.sections && transcript.sections.length > 1
              ? await Promise.all(transcript.sections.map((_, idx) => buildRow(String(idx))))
              : undefined;
          forwardButtons = { fullNote, bySection };
        }

        const rendered = renderTranscriptEmail(
          { ...job, durationSec: transcript.durationSec ?? job.durationSec },
          transcript,
          signedUrl,
          ttlDays,
          { timezone: env.DISPLAY_TIMEZONE, forwardButtons },
        );
        return sendTranscriptEmail(env, rendered, {
          idempotencyKey: `plaud-dock-${instanceId}`,
        });
      },
    );
    emailId = emailRes.id;
  }

  return {
    r2Key: job.r2Key,
    transcriptTextKey: keys.textKey,
    transcriptJsonKey: keys.jsonKey,
    provider: transcript.provider,
    model: transcript.model,
    durationSec: transcript.durationSec,
    wordCount: transcript.wordCount ?? countWords(transcript.text),
    charCount: transcript.text.length,
    emailSent: !emailDisabled,
    emailId,
  };
}
