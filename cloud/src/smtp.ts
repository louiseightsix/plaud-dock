//! Lightweight RFC 5321 / 4954 SMTP client built on Cloudflare Workers `cloudflare:sockets`.
//! Supports implicit TLS (port 465),
//! STARTTLS upgrade (port 587), AUTH PLAIN & AUTH LOGIN, and UTF-8 MIME multipart emails.

export type SmtpTlsMode = "on" | "starttls" | "off";

export interface SmtpConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  tlsMode: SmtpTlsMode;
  ehloDomain?: string;
}

export interface SmtpMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  messageId?: string;
}

export interface SmtpSocketLike {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
  startTls?(options?: { expectedServerHostname?: string }): SmtpSocketLike;
}

export type SmtpDialer = (
  address: { hostname: string; port: number },
  options: { secureTransport: SmtpTlsMode; allowHalfOpen: boolean },
) => Promise<SmtpSocketLike> | SmtpSocketLike;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Extract bare email address from `"Display Name <user@example.com>"` or `"user@example.com"`. */
export function extractEmailAddress(raw: string): string {
  const trimmed = raw.trim();
  const angleMatch = /<([^<>]+)>/.exec(trimmed);
  const addr = (angleMatch?.[1] ?? trimmed).trim();
  if (!addr || /[\r\n\s<>]/.test(addr) || !addr.includes("@")) {
    throw new Error(`Invalid email address for SMTP envelope: "${raw}"`);
  }
  return addr;
}

function assertNoCrlf(value: string, fieldName: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`SMTP ${fieldName} must not contain CR or LF characters`);
  }
}

function utf8ToBase64(input: string): string {
  const bytes = encoder.encode(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function wrapBase64Lines(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join("\r\n");
}

function encodeHeaderUtf8(value: string): string {
  assertNoCrlf(value, "header");
  if (/^[\x20-\x7e]*$/.test(value)) {
    return value;
  }
  return `=?UTF-8?B?${utf8ToBase64(value)}?=`;
}

function sanitizeMessageIdLocal(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
  return cleaned || `plaud-${Date.now()}`;
}

export function buildMimeMessage(message: SmtpMessage, domain: string): {
  raw: string;
  messageId: string;
} {
  assertNoCrlf(message.from, "From");
  for (const recipient of message.to) {
    assertNoCrlf(recipient, "To");
  }
  assertNoCrlf(message.subject, "Subject");

  const idLocal = message.messageId
    ? sanitizeMessageIdLocal(message.messageId)
    : `plaud-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const messageId = `<${idLocal}@${domain}>`;
  const dateHeader = new Date().toUTCString().replace("GMT", "+0000");
  const textB64 = wrapBase64Lines(utf8ToBase64(message.text));

  const commonHeaders = [
    `Date: ${dateHeader}`,
    `Message-ID: ${messageId}`,
    `From: ${message.from}`,
    `To: ${message.to.join(", ")}`,
    `Subject: ${encodeHeaderUtf8(message.subject)}`,
    `MIME-Version: 1.0`,
  ];

  let lines: string[];
  if (message.html === undefined) {
    lines = [
      ...commonHeaders,
      `Content-Type: text/plain; charset=utf-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      textB64,
      ``,
    ];
  } else {
    const boundary = `----plaud_dock_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const htmlB64 = wrapBase64Lines(utf8ToBase64(message.html));
    lines = [
      ...commonHeaders,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset=utf-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      textB64,
      ``,
      `--${boundary}`,
      `Content-Type: text/html; charset=utf-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      htmlB64,
      ``,
      `--${boundary}--`,
      ``,
    ];
  }

  // RFC 5321 §4.5.2 dot-stuffing for DATA transparency
  const body = lines.join("\r\n");
  const stuffed = body.replace(/(^|\r\n)\./g, "$1..");
  return { raw: `${stuffed}\r\n.\r\n`, messageId };
}

class SmtpChannel {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer = "";

  constructor(private socket: SmtpSocketLike) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  async writeLine(line: string): Promise<void> {
    await this.writer.write(encoder.encode(`${line}\r\n`));
  }

  async writeRaw(payload: string): Promise<void> {
    await this.writer.write(encoder.encode(payload));
  }

  private async readLine(): Promise<string> {
    while (true) {
      const nlIndex = this.buffer.indexOf("\n");
      if (nlIndex !== -1) {
        const line = this.buffer.slice(0, nlIndex).replace(/\r$/, "");
        this.buffer = this.buffer.slice(nlIndex + 1);
        return line;
      }
      const { value, done } = await this.reader.read();
      if (done) {
        throw new Error("SMTP connection closed unexpectedly while awaiting response");
      }
      this.buffer += decoder.decode(value, { stream: true });
    }
  }

  async readResponse(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.readLine();
      lines.push(line);
      const match = /^(\d{3})([ -])?(.*)$/.exec(line);
      if (!match?.[1]) {
        throw new Error(`Malformed SMTP server response: ${line.slice(0, 200)}`);
      }
      if (match[2] !== "-") {
        return { code: Number(match[1]), lines };
      }
    }
  }

  async command(
    line: string,
    expectedCodes: number[],
    redactedLabel?: string,
  ): Promise<{ code: number; lines: string[] }> {
    await this.writeLine(line);
    const res = await this.readResponse();
    if (!expectedCodes.includes(res.code)) {
      const label = redactedLabel ?? line.split(" ")[0];
      throw new Error(`SMTP ${label} failed (${res.code}): ${res.lines.join(" | ").slice(0, 300)}`);
    }
    return res;
  }

  releaseLocks(): void {
    this.reader.releaseLock();
    this.writer.releaseLock();
  }

  upgradeTo(tlsSocket: SmtpSocketLike): void {
    this.socket = tlsSocket;
    this.buffer = "";
    this.reader = tlsSocket.readable.getReader();
    this.writer = tlsSocket.writable.getWriter();
  }

  async close(): Promise<void> {
    try {
      this.reader.releaseLock();
    } catch {
      // ignore if already released
    }
    try {
      this.writer.releaseLock();
    } catch {
      // ignore if already released
    }
    await this.socket.close().catch(() => {});
  }
}

async function defaultCloudflareDialer(
  address: { hostname: string; port: number },
  options: { secureTransport: SmtpTlsMode; allowHalfOpen: boolean },
): Promise<SmtpSocketLike> {
  const { connect } = await import("cloudflare:sockets");
  return connect(address, options) as unknown as SmtpSocketLike;
}

function serverSupportsAuthMethod(ehloLines: string[], method: string): boolean {
  const upper = method.toUpperCase();
  return ehloLines.some((line) => {
    const m = /^250[ -]AUTH(?: |=)(.+)$/i.exec(line);
    if (!m?.[1]) return false;
    return m[1]
      .toUpperCase()
      .split(/\s+/)
      .includes(upper);
  });
}

export async function sendSmtpEmail(
  config: SmtpConfig,
  message: SmtpMessage,
  dialer: SmtpDialer = defaultCloudflareDialer,
): Promise<{ id: string }> {
  if (!config.host.trim()) {
    throw new Error("SMTP_HOST is not configured");
  }
  if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535) {
    throw new Error(`Invalid SMTP_PORT: ${config.port}`);
  }
  if (config.port === 25) {
    throw new Error("SMTP port 25 is blocked by Cloudflare Workers; use port 465 (TLS) or 587 (STARTTLS)");
  }
  if (!config.username || !config.password) {
    throw new Error("SMTP_USER and SMTP_PASS must be configured");
  }

  const fromAddr = extractEmailAddress(message.from);
  const rcptAddrs = message.to.map(extractEmailAddress);
  if (rcptAddrs.length === 0) {
    throw new Error("SMTP requires at least one recipient");
  }

  const domain = config.ehloDomain?.trim() || fromAddr.split("@")[1] || "plaud-dock.local";
  const { raw: mimePayload, messageId } = buildMimeMessage(message, domain);

  let socket = await dialer(
    { hostname: config.host.trim(), port: config.port },
    { secureTransport: config.tlsMode, allowHalfOpen: false },
  );
  const channel = new SmtpChannel(socket);

  try {
    // 1. Server greeting
    const greeting = await channel.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting (${greeting.code}): ${greeting.lines.join(" | ")}`);
    }

    // 2. EHLO
    let ehlo = await channel.command(`EHLO ${domain}`, [250]);

    // 3. Optional STARTTLS upgrade (e.g., port 587)
    if (config.tlsMode === "starttls") {
      await channel.command("STARTTLS", [220]);
      if (typeof socket.startTls !== "function") {
        throw new Error("Socket does not support startTls() upgrade");
      }
      // Cloudflare `cloudflare:sockets` requires releasing stream locks before calling startTls().
      channel.releaseLocks();
      socket = socket.startTls({ expectedServerHostname: config.host.trim() });
      channel.upgradeTo(socket);
      ehlo = await channel.command(`EHLO ${domain}`, [250]);
    }

    // 4. Authenticate (prefer AUTH PLAIN, fall back to AUTH LOGIN if PLAIN isn't advertised)
    const supportsPlain = serverSupportsAuthMethod(ehlo.lines, "PLAIN");
    const supportsLogin = serverSupportsAuthMethod(ehlo.lines, "LOGIN");

    if (supportsPlain || !supportsLogin) {
      const plainToken = utf8ToBase64(`\0${config.username}\0${config.password}`);
      await channel.command(`AUTH PLAIN ${plainToken}`, [235], "AUTH PLAIN");
    } else {
      await channel.command("AUTH LOGIN", [334], "AUTH LOGIN");
      await channel.command(utf8ToBase64(config.username), [334], "AUTH LOGIN user");
      await channel.command(utf8ToBase64(config.password), [235], "AUTH LOGIN pass");
    }

    // 5. Envelope + DATA
    await channel.command(`MAIL FROM:<${fromAddr}>`, [250]);
    for (const rcpt of rcptAddrs) {
      await channel.command(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await channel.command("DATA", [354]);
    await channel.writeRaw(mimePayload);
    const dataResp = await channel.readResponse();
    if (dataResp.code !== 250) {
      throw new Error(
        `SMTP DATA rejected (${dataResp.code}): ${dataResp.lines.join(" | ").slice(0, 300)}`,
      );
    }

    // 6. Polite QUIT (ignore close race)
    await channel.command("QUIT", [221]).catch(() => {});

    return { id: messageId };
  } finally {
    await channel.close();
  }
}
