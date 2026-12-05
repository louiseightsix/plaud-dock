export type SttProvider = "workers-ai-whisper" | "workers-ai-nova3" | "parakeet";

export interface TranscribeJobParams {
  r2Key: string;
  sessionId: string;
  deviceSerial: string;
  recordedAtIso: string;
  sizeBytes: number;
  contentType: string;
  durationSec?: number;
}

export interface TranscriptionResult {
  provider: SttProvider;
  model: string;
  text: string;
  language?: string;
  durationSec?: number;
}

export interface WorkflowBinding<P> {
  create(options: { id?: string; params: P }): Promise<{ id: string }>;
}

export interface Env {
  RECORDINGS: R2Bucket;
  AI: Ai;
  TRANSCRIBE_WORKFLOW: WorkflowBinding<TranscribeJobParams>;

  // Plain vars (wrangler.jsonc)
  STT_PROVIDER?: string;
  WHISPER_MODEL?: string;
  NOVA3_MODEL?: string;
  SIGNED_URL_TTL_SECONDS?: string;
  PUBLIC_BASE_URL?: string;
  EMAIL_FROM?: string;
  EMAIL_TO?: string;

  // Secrets (`wrangler secret put` / `.dev.vars`)
  INGEST_API_TOKEN: string;
  DOWNLOAD_SIGNING_SECRET: string;
  RESEND_API_KEY: string;
  PARAKEET_API_URL?: string;
  PARAKEET_API_KEY?: string;
  PARAKEET_MODEL?: string;
}
