/**
 * #899: an agent that reads files a project's own transcriber bills a dollar for, in a workflow of its own, in
 * one with a side path, as a child and as a branch of a launch — so a test makes its step fail after it spent
 * and reads what each record holds.
 */
import { Application } from "../../src/application/application.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { WorkflowFinishTextDto } from "../../src/dto/index.js";
import type { FileContent } from "../../src/files/file-bytes.js";
import { FilePolicy } from "../../src/files/file-policy.js";
import { FileTranscriber, type TranscriptionResult } from "../../src/files/file-transcriber.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import {
  Agent,
  GuardrailVerdict,
  Injectable,
  OutputGuardrail,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline as prompt,
} from "../../src/index.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds, Ttl, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toAgent, toFinish } from "../helpers/flow.js";
import { BundleDto, FetchTool } from "./reader.factory.js";

/** The bytes of a file the transcriber cannot read. */
export const UNREADABLE = Buffer.from("%PDF-1.7 unreadable");

/** A project's own transcriber: a dollar a file, and a failure of its own. */
@Injectable()
export class DollarTranscriber extends FileTranscriber {
  transcribe(file: FileContent): Promise<TranscriptionResult> {
    if (Buffer.from(file.bytes).equals(UNREADABLE))
      return Promise.reject(new Error("the scanner is down"));
    return Promise.resolve({ text: "a page", cost: usd(1) });
  }
}

/** Blocks an answer that says "secret". */
@OutputGuardrail({ name: "spend-guardrail", description: "Blocks secrets", refusal: "Blocked." })
class SpendGuardrail {
  check({ text }: { readonly text: string }): GuardrailVerdict {
    return text.includes("secret") ? GuardrailVerdict.blocked() : GuardrailVerdict.passed();
  }
}

@Agent({
  name: "spend-agent",
  description: "Reads files",
  prompt: prompt("Read the files."),
  model: "local/reader",
  input: { bundle: BundleDto },
  tools: [FetchTool],
  guardrails: [SpendGuardrail],
  files: ModelFiles.of({
    views: [FileView.Transcription],
    sources: [FileSource.Input, FileSource.ToolResults],
    maxFiles: 2,
  }),
})
export class SpendAgent {}

@WorkflowStart({ name: "spend-workflow-start", description: "A bundle", input: BundleDto })
export class SpendStart {}

@WorkflowStart({ name: "spend-side-workflow-start", description: "A bundle", input: BundleDto })
export class SpendSideStart {}

@WorkflowStart({ name: "spend-parent-workflow-start", description: "A bundle", input: BundleDto })
export class SpendParentStart {}

@WorkflowStart({ name: "spend-launch-workflow-start", description: "A bundle", input: BundleDto })
export class SpendLaunchStart {}

@WorkflowFinish({
  name: "spend-workflow-finish",
  description: "The reading",
  output: WorkflowFinishTextDto,
})
class SpendFinish {}

@WorkflowFinish({ name: "spend-side-workflow-finish", description: "Unread", output: BundleDto })
class SpendSideFinish {}

@FilePolicy({ ttl: hours(24), name: "spend-file-policy" })
class SpendFilePolicy {}

const COMMON = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  filePolicy: SpendFilePolicy,
  defaults: {
    actions: { timeout: seconds(30) },
    models: { maxTokens: 1000, temperature: 0 },
  },
} as const;

@Workflow({
  name: "spend-workflow",
  ...COMMON,
  flow: [onStart(SpendStart).toAgent(SpendAgent).toFinish(SpendFinish)],
})
class SpendWorkflow {}

@Workflow({
  name: "spend-side-workflow",
  ...COMMON,
  flow: [
    onStart(SpendSideStart)
      .toAgent(SpendAgent)
      .onError(Error, toFinish(SpendSideFinish))
      .toFinish(SpendFinish),
  ],
})
class SpendSideWorkflow {}

@Workflow({
  name: "spend-parent-workflow",
  ...COMMON,
  flow: [
    onStart(SpendParentStart)
      .toWorkflow(SpendWorkflow)
      .onError(StepError.Child, toFinish(SpendSideFinish))
      .toFinish(SpendFinish),
  ],
})
class SpendParentWorkflow {}

/** The agent as the one branch of a launch whose failure nothing takes. */
@Workflow({
  name: "spend-launch-workflow",
  ...COMMON,
  flow: [
    onStart(SpendLaunchStart)
      .inParallel([toAgent(SpendAgent)])
      .join()
      .toFinish(SpendFinish),
  ],
})
class SpendLaunchWorkflow {}

@Application({
  name: "spend-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SpendWorkflow, SpendSideWorkflow, SpendParentWorkflow, SpendLaunchWorkflow],
  providers: [InMemoryFileRepository, DollarTranscriber],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
})
export class SpendApplication {}
