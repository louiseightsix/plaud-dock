//! Cloudflare Workflow: fetch audio from R2 -> transcribe -> store transcript in R2 -> email.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import { renderTranscriptEmail, sendTranscriptEmail } from "./email";
import { buildSignedRecordingUrl } from "./signing";
import { transcribeAudio } from "./transcribe";
import type { Env, TranscribeJobParams, TranscriptionResult } from "./types";

export class TranscribeRecordingWorkflow extends WorkflowEntrypoint<Env, TranscribeJobParams> {
  async run(event: WorkflowEvent<TranscribeJobParams>, step: WorkflowStep): Promise<void> {
    const job = event.payload;

    // Step 1: Fetch recording from private R2, transcribe, and persist transcript to R2.
    const transcript: TranscriptionResult = await step.do(
      "transcribe-recording",
      {
        retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
        timeout: "5 minutes",
      },
      async () => {
        const obj = await this.env.RECORDINGS.get(job.r2Key);
        if (!obj) {
          throw new Error(`Recording not found in R2: ${job.r2Key}`);
        }
        const audioBytes = new Uint8Array(await obj.arrayBuffer());
        const filename = job.r2Key.split("/").pop() ?? `plaud_${job.sessionId}.ogg`;
        const result = await transcribeAudio(this.env, audioBytes, filename, job.contentType);

        const baseTranscriptKey = job.r2Key
          .replace(/^recordings\//, "transcripts/")
          .replace(/\.[^.]+$/, "");
        await this.env.RECORDINGS.put(`${baseTranscriptKey}.txt`, result.text, {
          httpMetadata: { contentType: "text/plain; charset=utf-8" },
        });
        await this.env.RECORDINGS.put(
          `${baseTranscriptKey}.json`,
          JSON.stringify({ job, transcript: result }, null, 2),
          { httpMetadata: { contentType: "application/json; charset=utf-8" } },
        );

        return result;
      },
    );

    // Step 2: Generate private HMAC-signed Worker download URL for the R2 recording.
    const ttlSeconds = Number(this.env.SIGNED_URL_TTL_SECONDS ?? "604800") || 604800;
    const baseUrl = this.env.PUBLIC_BASE_URL ?? "https://plaud-dock-worker.workers.dev";
    const signedUrl = await step.do("sign-audio-link", async () => {
      return buildSignedRecordingUrl(
        baseUrl,
        job.r2Key,
        this.env.DOWNLOAD_SIGNING_SECRET,
        ttlSeconds,
      );
    });

    // Step 3: Send transcript + private audio link email via Resend.
    await step.do(
      "send-email",
      {
        retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
        timeout: "30 seconds",
      },
      async () => {
        const ttlDays = Math.max(1, Math.round(ttlSeconds / 86400));
        const rendered = renderTranscriptEmail(job, transcript, signedUrl, ttlDays);
        await sendTranscriptEmail(this.env, rendered);
      },
    );
  }
}
