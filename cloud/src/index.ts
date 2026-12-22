import { handleRequest } from "./app";
import type { Env } from "./types";

export { TranscribeRecordingWorkflow } from "./workflow";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, { ctx });
  },
} satisfies ExportedHandler<Env>;
