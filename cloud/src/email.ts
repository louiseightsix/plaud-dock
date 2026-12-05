//! Email formatting & delivery via Resend HTTP API.

import type { Env, TranscribeJobParams, TranscriptionResult } from "./types";

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "unknown";
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

export function renderTranscriptEmail(
  job: TranscribeJobParams,
  transcript: TranscriptionResult,
  signedAudioUrl: string,
  ttlDays: number,
): RenderedEmail {
  const dateLabel = job.recordedAtIso.replace("T", " ").replace(/\.\d+Z$/, " UTC");
  const durationLabel = formatDuration(transcript.durationSec ?? job.durationSec);
  const bodyText = transcript.text || "(No speech detected in recording)";

  const subject = `Plaud Note Transcript — ${dateLabel}`;

  const text = [
    `Plaud Note Recording`,
    `Recorded: ${dateLabel}`,
    `Duration: ${durationLabel} | Size: ${formatBytes(job.sizeBytes)}`,
    `Session:  ${job.sessionId}`,
    `Model:    ${transcript.model}`,
    ``,
    `Listen / Download Audio (private link valid for ${ttlDays}d):`,
    signedAudioUrl,
    ``,
    `--- Transcript ---`,
    ``,
    bodyText,
  ].join("\n");

  const html = `<!doctype html>
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; max-width: 680px; margin: 0 auto; padding: 20px; line-height: 1.6;">
    <h2 style="margin: 0 0 8px 0;">Plaud Note Transcript</h2>
    <p style="margin: 0 0 16px 0; color: #6b7280; font-size: 14px;">
      <strong>Recorded:</strong> ${escapeHtml(dateLabel)} &middot;
      <strong>Duration:</strong> ${escapeHtml(durationLabel)} &middot;
      <strong>Size:</strong> ${escapeHtml(formatBytes(job.sizeBytes))}<br />
      <strong>Session:</strong> <code>${escapeHtml(job.sessionId)}</code> &middot;
      <strong>Model:</strong> <code>${escapeHtml(transcript.model)}</code>
    </p>
    <p style="margin: 0 0 20px 0;">
      <a href="${escapeHtml(signedAudioUrl)}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 10px 16px; border-radius: 6px; font-weight: 500;">
        Listen / Download Audio (.ogg)
      </a>
      <span style="display: block; margin-top: 6px; font-size: 12px; color: #6b7280;">
        Private signed R2 link &mdash; expires in ${ttlDays} day(s).
      </span>
    </p>
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;" />
    <div style="white-space: pre-wrap; font-size: 15px;">${escapeHtml(bodyText)}</div>
  </body>
</html>`;

  return { subject, text, html };
}

export async function sendTranscriptEmail(
  env: Env,
  email: RenderedEmail,
): Promise<{ id: string }> {
  const from = env.EMAIL_FROM;
  const to = env.EMAIL_TO;
  if (!from || !to) {
    throw new Error("EMAIL_FROM and EMAIL_TO vars must be configured");
  }
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY secret is not configured");
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject: email.subject,
      text: email.text,
      html: email.html,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  return (await res.json()) as { id: string };
}
