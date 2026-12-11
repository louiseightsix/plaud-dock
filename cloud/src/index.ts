import { handleRequest } from "./app";
import type { Env } from "./types";

export { TranscribeRecordingWorkflow } from "./workflow";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
