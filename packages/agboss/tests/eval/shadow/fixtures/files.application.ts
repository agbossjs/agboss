// #1683 fixture: what a shadow replay gives a candidate of the files a kept execution held — an agent that is given
// two files (an image and a PDF) and reads them as parts and as transcriptions, on a transport model provider that
// says what reached it: the files' parts (digest and signature of the bytes) and how many transcriptions it was asked
// for. The application keeps its executions on the test's SQLite file. `filesApplicationOf` builds the candidate.
import { createHash } from "node:crypto";
import {
  Agent,
  Application,
  SqliteExecutionHistoryRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../../src/index.js";
import { FileDto } from "../../../../src/dto/standard/file.js";
import { Nested, Text, WorkflowFinishTextDto } from "../../../../src/dto/index.js";
import { FileView, ModelFiles } from "../../../../src/files/model-files.js";
import {
  ModelProvider,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../../src/models/index.js";
import type { Class } from "../../../../src/components/injection.js";
import { FilePolicy } from "../../../../src/files/file-policy.js";
import { days, hours, minutes, seconds } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";
import { sqliteTestStorage } from "../../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** What reached the model provider: the parts of the agent's calls, and how many transcriptions it was asked for. */
export const filesWorld = {
  parts: [] as { readonly mediaType: string; readonly sha256: string; readonly head: string }[],
  transcriptions: 0,
};

export class ScanBundleDto {
  @Nested(FileDto, { prompt: "the picture" })
  picture!: FileDto;

  @Nested(FileDto, { prompt: "the document" })
  document!: FileDto;

  @Text({ prompt: "a note", optional: true })
  note?: string;
}

const USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };

@ModelProvider({
  name: "files-model-provider",
  description: "says what reached it of the files",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
})
export class FilesModelProvider implements ModelProviderHandler {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const [system] = request.messages;
    if (system?.text.includes("You transcribe a file")) {
      filesWorld.transcriptions += 1;
      return Promise.resolve({ text: "the transcript of the file", usage: USAGE });
    }
    for (const message of request.messages)
      for (const part of message.parts ?? [])
        if ("data" in part)
          filesWorld.parts.push({
            mediaType: part.mediaType,
            sha256: createHash("sha256").update(Buffer.from(part.data, "base64")).digest("hex"),
            head: Buffer.from(part.data, "base64").subarray(0, 8).toString("latin1"),
          });
    return Promise.resolve({ text: "read both files", usage: USAGE });
  }
}

/** The application; `transcriptionModel` is what the candidate transcribes with. */
export function filesApplicationOf(transcriptionModel = "local/vision"): {
  readonly FilesApplication: Class;
  readonly FilesStart: Class;
} {
  @Agent({
    name: "scan-reader-agent",
    description: "Reads the bundle",
    prompt: inline("Read the files."),
    model: "local/reader",
    input: { bundle: ScanBundleDto },
    files: ModelFiles.of({ views: [FileView.Original, FileView.Transcription] }),
  })
  class ScanReaderAgent {}

  @WorkflowStart({
    name: "scan-reader-workflow-start",
    description: "A bundle",
    input: ScanBundleDto,
  })
  class FilesStart {}

  @WorkflowFinish({
    name: "scan-reader-workflow-finish",
    description: "The reading",
    output: WorkflowFinishTextDto,
  })
  class FilesFinish {}

  @FilePolicy({ name: "scan-reader-file-policy", ttl: hours(24) })
  class ScanReaderFilePolicy {}

  @Workflow({
    name: "scan-reader-workflow",
    filePolicy: ScanReaderFilePolicy,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(FilesStart).toAgent(ScanReaderAgent).toFinish(FilesFinish)],
    defaults: { models: { maxTokens: 1000, temperature: 0 }, files: { transcriptionModel } },
  })
  class ScanReaderWorkflow {}

  @Application({
    name: "scan-reader-application",
    version: "1.0.0",
    modelProvider: FilesModelProvider,
    providers: [FilesModelProvider],
    storage: sqliteTestStorage({ only: [SqliteExecutionHistoryRepository] }),
    workflows: [ScanReaderWorkflow],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
  })
  class FilesApplication {}

  return { FilesApplication, FilesStart };
}
