//! Email formatting & pluggable delivery via SMTP (`cloudflare:sockets`) or Resend HTTP API.

import { sendSmtpEmail, type SmtpDialer, type SmtpTlsMode } from "./smtp";
import { countWords } from "./transcribe";
import type {
  EmailProvider,
  Env,
  TranscribeJobParams,
  TranscriptionResult,
  TranscriptSection,
} from "./types";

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

export interface ForwardButtonSpec {
  label: string;
  badgeUrl: string;
  width: number;
}

export interface ForwardButtonsConfig {
  fullNote?: ForwardButtonSpec[];
  bySection?: ForwardButtonSpec[][];
}

export interface RenderEmailOptions {
  timezone?: string;
  forwardButtons?: ForwardButtonsConfig;
}

export function badgeWidthForLabel(label: string): number {
  return Math.max(96, Math.min(180, label.trim().length * 8 + 28));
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

export function buildSubjectFromSections(
  sections: readonly TranscriptSection[] | undefined,
  fallbackText: string,
  maxChars = 90,
): string {
  if (!sections || sections.length === 0) {
    return buildSubjectFromTranscript(fallbackText);
  }
  const titles = sections.map((s) => s.title.trim()).filter((t) => t.length > 0);
  if (titles.length === 0) {
    return buildSubjectFromTranscript(fallbackText);
  }
  const combined = titles.join(" · ");
  if (combined.length <= maxChars) return combined;
  const sliced = combined.slice(0, maxChars - 1);
  const lastBreak = Math.max(sliced.lastIndexOf(" · "), sliced.lastIndexOf(" "));
  const trimmed = (lastBreak > 20 ? sliced.slice(0, lastBreak) : sliced).replace(/[\s·]+$/, "");
  return `${trimmed}…`;
}

function renderHtmlParagraphs(rawText: string, paragraphMarginBottom = 14): string {
  const paragraphs = rawText
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (paragraphs.length === 0) {
    return `<p style="font-size: 16px; margin: 0 0 ${paragraphMarginBottom}px 0; line-height: 1.65;">(No speech detected in recording)</p>`;
  }

  return paragraphs
    .map((para, idx) => {
      const mb = idx === paragraphs.length - 1 ? 0 : paragraphMarginBottom;
      const htmlPara = escapeHtml(para).replace(/\n/g, "<br />");
      return `<p style="font-size: 16px; margin: 0 0 ${mb}px 0; line-height: 1.65;">${htmlPara}</p>`;
    })
    .join("\n      ");
}

function sanitizeCssUrl(url: string): string {
  return url.replace(/["'\\\r\n)]/g, "");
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
  const sections = transcript.sections && transcript.sections.length > 0 ? transcript.sections : undefined;
  const downloadUrl = withDownloadQuery(signedAudioUrl);
  const langLabel = transcript.language ? ` | Language: ${transcript.language}` : "";

  const subject = buildSubjectFromSections(sections, transcript.text);

  const plainBody = sections
    ? sections.length === 1
      ? sections[0]!.text
      : sections.map((s) => `## ${s.title}\n\n${s.text}`).join("\n\n---\n\n")
    : bodyText;

  const text = [
    plainBody,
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

  const forwardButtons = options?.forwardButtons;
  const cssRules: string[] = [];
  let buttonCounter = 0;

  const renderPillRow = (buttons: readonly ForwardButtonSpec[] | undefined, prefixLabel?: string): string => {
    if (!buttons || buttons.length === 0) return "";
    const pills: string[] = [];
    for (const btn of buttons) {
      const uid = `b${buttonCounter++}`;
      const width = Math.max(80, Math.min(240, Math.round(btn.width)));
      const safeUrl = sanitizeCssUrl(btn.badgeUrl);
      cssRules.push(
        `.fwd-btn-${uid} { width: ${width}px; }`,
        `.fwd-cb-${uid}:checked + .fwd-btn-${uid} .fwd-badge { background-image: url("${safeUrl}"); background-size: ${width}px 28px; }`,
      );
      pills.push(
        `<input type="checkbox" id="fwd-${uid}" class="fwd-cb fwd-cb-${uid}" />` +
          `<label for="fwd-${uid}" class="fwd-btn fwd-btn-${uid}">` +
          `<span class="fwd-idle">${escapeHtml(btn.label)}</span>` +
          `<span class="fwd-sending">Sending…</span>` +
          `<span class="fwd-badge"></span>` +
          `</label>`,
      );
    }
    const labelHtml = prefixLabel
      ? `<span style="display: inline-block; font-size: 12px; font-weight: 600; color: #6b7280; margin: 0 8px 6px 0; vertical-align: middle;">${escapeHtml(prefixLabel)}</span>`
      : "";
    return `<div style="margin: 0 0 12px 0; line-height: 1;">${labelHtml}${pills.join("")}</div>`;
  };

  let htmlContent = "";
  const fullNoteButtons = forwardButtons?.fullNote;

  if (sections && sections.length > 1) {
    const topBar = renderPillRow(fullNoteButtons, "Send full note:");
    const topBarHtml = topBar
      ? `<div style="padding: 0 0 10px 0; margin: 0 0 20px 0; border-bottom: 1px solid #e5e7eb;">${topBar}</div>\n    `
      : "";
    const sectionsHtml = sections
      .map((sec, idx) => {
        const secButtons = renderPillRow(forwardButtons?.bySection?.[idx]);
        const paragraphsHtml = renderHtmlParagraphs(sec.text);
        const divider =
          idx < sections.length - 1
            ? `\n      <hr style="border: none; border-top: 1px solid #f3f4f6; margin: 22px 0;" />`
            : "";
        return (
          `<section style="margin: 0 0 24px 0;">\n` +
          `      <h3 style="font-size: 17px; font-weight: 600; color: #111827; margin: 0 0 8px 0; line-height: 1.35;">${escapeHtml(sec.title)}</h3>\n` +
          (secButtons ? `      ${secButtons}\n` : "") +
          `      ${paragraphsHtml}${divider}\n` +
          `    </section>`
        );
      })
      .join("\n    ");
    htmlContent = `${topBarHtml}${sectionsHtml}`;
  } else if (sections && sections.length === 1) {
    const only = sections[0]!;
    // Single-topic note: show one row of workspace buttons right at the top (no duplicate full-note bar).
    const topButtons = renderPillRow(fullNoteButtons ?? forwardButtons?.bySection?.[0]);
    htmlContent =
      `<section style="margin: 0 0 28px 0;">\n` +
      `      <h3 style="font-size: 17px; font-weight: 600; color: #111827; margin: 0 0 8px 0; line-height: 1.35;">${escapeHtml(only.title)}</h3>\n` +
      (topButtons ? `      ${topButtons}\n` : "") +
      `      ${renderHtmlParagraphs(only.text)}\n` +
      `    </section>`;
  } else {
    const topBar = renderPillRow(fullNoteButtons, "Send full note:");
    const topBarHtml = topBar ? `${topBar}\n    ` : "";
    htmlContent = `${topBarHtml}<div style="margin: 0 0 28px 0;">\n      ${renderHtmlParagraphs(bodyText)}\n    </div>`;
  }

  const styleBlock =
    cssRules.length > 0
      ? `\n  <head>\n    <meta charset="utf-8" />\n    <style>\n` +
        `      .fwd-cb { display: none; }\n` +
        `      .fwd-btn { display: inline-block; position: relative; height: 28px; line-height: 26px; text-align: center; border-radius: 6px; background: #f3f4f6; color: #111827; border: 1px solid #d1d5db; font-size: 12px; font-weight: 500; cursor: pointer; user-select: none; overflow: hidden; vertical-align: middle; margin: 0 6px 6px 0; box-sizing: border-box; }\n` +
        `      .fwd-btn .fwd-sending, .fwd-btn .fwd-badge { display: none; }\n` +
        `      .fwd-cb:checked + .fwd-btn { border: 0; line-height: 28px; background-color: #fef3c7; color: #92400e; pointer-events: none; cursor: default; }\n` +
        `      .fwd-cb:checked + .fwd-btn .fwd-idle { display: none; }\n` +
        `      .fwd-cb:checked + .fwd-btn .fwd-sending { display: block; width: 100%; height: 28px; line-height: 28px; }\n` +
        `      .fwd-cb:checked + .fwd-btn .fwd-badge { display: block; position: relative; z-index: 2; opacity: 0.999; width: 100%; height: 28px; margin-top: -28px; background-repeat: no-repeat; background-position: center; }\n` +
        `      ${cssRules.join("\n      ")}\n` +
        `    </style>\n  </head>`
      : "";

  const html = `<!doctype html>
<html>${styleBlock}
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; max-width: 680px; margin: 0 auto; padding: 20px; line-height: 1.65;">
    ${htmlContent}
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
