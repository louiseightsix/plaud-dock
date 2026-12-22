export type SttProvider = "gemini" | "workers-ai-whisper" | "workers-ai-nova3" | "parakeet";
export type EmailProvider = "smtp" | "resend";

export interface TranscribeJobParams {
  r2Key: string;
  sessionId: string;
  deviceSerial: string;
  recordedAtIso: string;
  sizeBytes: number;
  contentType: string;
  durationSec?: number;
}

export interface TranscriptionSegment {
  start?: number;
  end?: number;
  text: string;
}

export interface TranscriptSection {
  title: string;
  text: string;
}

export interface TranscriptionResult {
  provider: SttProvider;
  model: string;
  text: string;
  language?: string;
  durationSec?: number;
  wordCount?: number;
  segments?: TranscriptionSegment[];
  sections?: TranscriptSection[];
  sectionModel?: string;
}

export interface WorkflowRunSummary {
  r2Key: string;
  transcriptTextKey: string;
  transcriptJsonKey: string;
  provider: SttProvider;
  model: string;
  durationSec?: number;
  wordCount: number;
  charCount: number;
  emailSent: boolean;
  emailId?: string;
}

export interface WorkflowInstanceHandle {
  id: string;
  status(): Promise<{
    status: string;
    error?: { name: string; message: string };
    output?: unknown;
  }>;
}

export interface WorkflowBinding<P> {
  create(options: { id?: string; params: P }): Promise<{ id: string }>;
  get?(id: string): Promise<WorkflowInstanceHandle>;
}

export interface Env {
  RECORDINGS: R2Bucket;
  AI: Ai;
  TRANSCRIBE_WORKFLOW: WorkflowBinding<TranscribeJobParams>;

  // Plain vars (wrangler.jsonc)
  STT_PROVIDER?: string;
  STT_LANGUAGE?: string;
  GEMINI_MODEL?: string;
  GEMINI_SECTION_MODEL?: string;
  GEMINI_TRANSCRIBE_MODE?: string;
  GEMINI_DIARIZATION?: string;
  GEMINI_CUSTOM_VOCABULARY?: string;
  GEMINI_API_BASE_URL?: string;
  WHISPER_MODEL?: string;
  NOVA3_MODEL?: string;
  SIGNED_URL_TTL_SECONDS?: string;
  FORWARD_URL_TTL_SECONDS?: string;
  PUBLIC_BASE_URL?: string;
  DISPLAY_TIMEZONE?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  EMAIL_TO?: string;
  EMAIL_ENABLED?: string;
  FORWARD_EMAIL_FROM?: string;
  FORWARD_TARGETS?: string;
  RESEND_API_BASE_URL?: string;

  // Secrets (`wrangler secret put` / `.dev.vars` / `pnpm secrets:push`)
  INGEST_API_TOKEN: string;
  DOWNLOAD_SIGNING_SECRET: string;
  GEMINI_API_KEY?: string;
  RESEND_API_KEY?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_TLS?: string;
  PARAKEET_API_URL?: string;
  PARAKEET_API_KEY?: string;
  PARAKEET_MODEL?: string;
}
