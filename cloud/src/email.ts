//! Email formatting & pluggable delivery via SMTP (`cloudflare:sockets`) or Resend HTTP API.

import { sendSmtpEmail, type SmtpDialer, type SmtpTlsMode } from "./smtp";
import { countWords } from "./transcribe";
import type { EmailProvider, Env, TranscribeJobParams, TranscriptionResult } from "./types";

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export interface ForwardTarget {
  id: string;
  label: string;
  email: string;
}

export interface PlainTextEmail {
  from?: string;
  to: string[];
  subject: string;
  text: string;
}

export interface RenderEmailOptions {
  timezone?: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "unknown";
  const total = Math.max(1, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function formatRecordedAt(iso: string, timezone?: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }

  const tz = timezone?.trim();
  if (tz && tz.toUpperCase() !== "UTC") {
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(parsed);
    } catch {
      // Fall back to ISO UTC formatting if DISPLAY_TIMEZONE is invalid.
    }
  }

  return parsed.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

export function buildSubjectFromTranscript(
  text: string,
  maxWords = 8,
  maxChars = 72,
): string {
  const normalized = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return "(No speech detected)";

  const allWords = normalized.split(" ");
  let truncated = allWords.length > maxWords;
  let candidate = allWords.slice(0, maxWords).join(" ");

  if (candidate.length > maxChars) {
    truncated = true;
    const sliced = candidate.slice(0, maxChars - 1);
    const lastSpace = sliced.lastIndexOf(" ");
    candidate = (lastSpace > 20 ? sliced.slice(0, lastSpace) : sliced).trimEnd();
  }

  return truncated ? `${candidate}…` : candidate;
}

function withDownloadQuery(signedAudioUrl: string): string {
  try {
    const url = new URL(signedAudioUrl);
    url.searchParams.set("download", "1");
    return url.toString();
  } catch {
    return `${signedAudioUrl}${signedAudioUrl.includes("?") ? "&" : "?"}download=1`;
  }
}

export function renderTranscriptEmail(
  job: TranscribeJobParams,
  transcript: TranscriptionResult,
  signedAudioUrl: string,
  ttlDays: number,
  options?: RenderEmailOptions,
): RenderedEmail {
  const dateLabel = formatRecordedAt(job.recordedAtIso, options?.timezone);
  const durationLabel = formatDuration(transcript.durationSec ?? job.durationSec);
  const words = transcript.wordCount ?? countWords(transcript.text);
  const bodyText = transcript.text || "(No speech detected in recording)";
  const downloadUrl = withDownloadQuery(signedAudioUrl);
  const langLabel = transcript.language ? ` | Language: ${transcript.language}` : "";

  const subject = buildSubjectFromTranscript(transcript.text);

  const text = [
    bodyText,
    ``,
    `---`,
    `Listen Audio (expires in ${ttlDays}d): ${signedAudioUrl}`,
    `Download Audio (.ogg): ${downloadUrl}`,
    ``,
    `Recorded: ${dateLabel}`,
    `Duration: ${durationLabel} | Size: ${formatBytes(job.sizeBytes)} | Words: ${words}${langLabel}`,
    `Session:  ${job.sessionId} (${job.deviceSerial})`,
    `Model:    ${transcript.model}`,
  ].join("\n");

  const html = `<!doctype html>
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; max-width: 680px; margin: 0 auto; padding: 20px; line-height: 1.65;">
    <div style="white-space: pre-wrap; font-size: 16px; margin: 0 0 28px 0;">${escapeHtml(bodyText)}</div>
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0 18px 0;" />
    <footer style="color: #6b7280; font-size: 13px; line-height: 1.5;">
      <p style="margin: 0 0 14px 0;">
        <a href="${escapeHtml(signedAudioUrl)}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 8px 14px; border-radius: 6px; font-weight: 500; font-size: 13px; margin-right: 8px;">
          Listen Audio (.ogg)
        </a>
        <a href="${escapeHtml(downloadUrl)}" style="display: inline-block; background: #f3f4f6; color: #111827; text-decoration: none; padding: 8px 14px; border-radius: 6px; font-weight: 500; font-size: 13px; border: 1px solid #d1d5db;">
          Download .ogg
        </a>
      </p>
      <p style="margin: 0;">
        <strong>Recorded:</strong> ${escapeHtml(dateLabel)} &middot;
        <strong>Duration:</strong> ${escapeHtml(durationLabel)} &middot;
        <strong>Size:</strong> ${escapeHtml(formatBytes(job.sizeBytes))} &middot;
        <strong>Words:</strong> ${words}${transcript.language ? ` &middot; <strong>Language:</strong> ${escapeHtml(transcript.language)}` : ""}<br />
        <strong>Session:</strong> <code>${escapeHtml(job.sessionId)}</code> &middot;
        <strong>Model:</strong> <code>${escapeHtml(transcript.model)}</code> &middot;
        Private link expires in ${ttlDays}d
      </p>
    </footer>
  </body>
</html>`;

  return { subject, text, html };
}

export function parseEmailRecipients(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((addr) => addr.trim())
    .filter((addr) => addr.length > 0);
}

function slugifyTargetId(label: string, fallbackIndex: number): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug || `target-${fallbackIndex + 1}`;
}

/**
 * Parse `FORWARD_TARGETS` formatted as comma-separated `Label=email@domain` pairs
 * (e.g. `Work=work@example.com, Personal=me@example.com`).
 */
export function parseForwardTargets(raw?: string): ForwardTarget[] {
  if (!raw) return [];
  const targets: ForwardTarget[] = [];
  const seenIds = new Set<string>();

  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const label = trimmed.slice(0, eq).trim();
    const email = trimmed.slice(eq + 1).trim();
    if (!label || !email || !email.includes("@")) continue;

    const baseId = slugifyTargetId(label, targets.length);
    let id = baseId;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    seenIds.add(id);
    targets.push({ id, label, email });
  }

  return targets;
}

export function resolveEmailProvider(env: Env): EmailProvider {
  const raw = env.EMAIL_PROVIDER?.trim().toLowerCase();
  if (raw === "smtp") return "smtp";
  if (raw === "resend") return "resend";
  if (env.SMTP_HOST?.trim()) return "smtp";
  return "resend";
}

function resolveSmtpTlsMode(rawTls: string | undefined, port: number): SmtpTlsMode {
  const normalized = rawTls?.trim().toLowerCase();
  if (normalized === "on" || normalized === "tls" || normalized === "implicit") return "on";
  if (normalized === "starttls") return "starttls";
  if (normalized === "off" || normalized === "none") return "off";
  return port === 465 ? "on" : "starttls";
}

export async function sendTranscriptEmail(
  env: Env,
  email: RenderedEmail,
  options?: { idempotencyKey?: string; smtpDialer?: SmtpDialer },
): Promise<{ id: string }> {
  const from = env.EMAIL_FROM?.trim();
  const recipients = parseEmailRecipients(env.EMAIL_TO);
  if (!from || recipients.length === 0) {
    throw new Error("EMAIL_FROM and EMAIL_TO must be configured");
  }

  const provider = resolveEmailProvider(env);
  if (provider === "smtp") {
    const host = env.SMTP_HOST?.trim() || "";
    const port = Number(env.SMTP_PORT?.trim() || "465");
    const tlsMode = resolveSmtpTlsMode(env.SMTP_TLS, port);
    return sendSmtpEmail(
      {
        host,
        port,
        username: env.SMTP_USER?.trim() || "",
        password: env.SMTP_PASS || "",
        tlsMode,
      },
      {
        from,
        to: recipients,
        subject: email.subject,
        text: email.text,
        html: email.html,
        messageId: options?.idempotencyKey,
      },
      options?.smtpDialer,
    );
  }

  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY secret is not configured");
  }

  const baseUrl = (env.RESEND_API_BASE_URL?.trim() || "https://api.resend.com").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.RESEND_API_KEY}`,
    "Content-Type": "application/json",
  };
  if (options?.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }

  const res = await fetch(`${baseUrl}/emails`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      from,
      to: recipients,
      subject: email.subject,
      text: email.text,
      html: email.html,
    }),
    signal: AbortSignal.timeout(25_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  return (await res.json()) as { id: string };
}

export async function sendPlainTextEmail(
  env: Env,
  email: PlainTextEmail,
  options?: { idempotencyKey?: string; smtpDialer?: SmtpDialer },
): Promise<{ id: string }> {
  const from = (email.from ?? env.FORWARD_EMAIL_FROM ?? env.EMAIL_FROM)?.trim();
  const recipients = email.to.map((addr) => addr.trim()).filter((addr) => addr.length > 0);
  if (!from || recipients.length === 0) {
    throw new Error("Sender (from) and at least one recipient (to) must be configured");
  }

  const provider = resolveEmailProvider(env);
  if (provider === "smtp") {
    const host = env.SMTP_HOST?.trim() || "";
    const port = Number(env.SMTP_PORT?.trim() || "465");
    const tlsMode = resolveSmtpTlsMode(env.SMTP_TLS, port);
    return sendSmtpEmail(
      {
        host,
        port,
        username: env.SMTP_USER?.trim() || "",
        password: env.SMTP_PASS || "",
        tlsMode,
      },
      {
        from,
        to: recipients,
        subject: email.subject,
        text: email.text,
        messageId: options?.idempotencyKey,
      },
      options?.smtpDialer,
    );
  }

  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY secret is not configured");
  }

  const baseUrl = (env.RESEND_API_BASE_URL?.trim() || "https://api.resend.com").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.RESEND_API_KEY}`,
    "Content-Type": "application/json",
  };
  if (options?.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }

  const res = await fetch(`${baseUrl}/emails`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      from,
      to: recipients,
      subject: email.subject,
      text: email.text,
    }),
    signal: AbortSignal.timeout(25_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  return (await res.json()) as { id: string };
}
