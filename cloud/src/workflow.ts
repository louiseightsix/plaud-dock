//! Cloudflare Workflow entrypoint delegating to the testable `runTranscriptionPipeline`.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import { runTranscriptionPipeline, type StepRunner } from "./pipeline";
import type { Env, TranscribeJobParams, WorkflowRunSummary } from "./types";

export class TranscribeRecordingWorkflow extends WorkflowEntrypoint<Env, TranscribeJobParams> {
  async run(
    event: WorkflowEvent<TranscribeJobParams>,
    step: WorkflowStep,
  ): Promise<WorkflowRunSummary> {
    return runTranscriptionPipeline(
      this.env,
      event.payload,
      event.instanceId,
      step as unknown as StepRunner,
    );
  }
}
