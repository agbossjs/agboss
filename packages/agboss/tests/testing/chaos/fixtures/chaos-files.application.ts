import {
  Action,
  Agent,
  DecidedBy,
  Idempotency,
  inline,
  Router,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import type { Class } from "../../../../src/components/injection.js";
import { FileDto, KeyText, List, Nested } from "../../../../src/dto/index.js";
import type { DtoClass } from "../../../../src/dto/types.js";
import { FilePolicy } from "../../../../src/files/file-policy.js";
import { AnswerFiles, FileView, ModelFiles } from "../../../../src/files/model-files.js";
import { InMemoryFileRepository } from "../../../../src/infrastructure/in-memory-file.repository.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../../src/units/index.js";
import { BundleDto } from "../../../files/reader.factory.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onAction, onStart, toAgent } from "../../../helpers/flow.js";

/** #1871 — workflows nobody wrote a scenario for, whose agents take files of some types only; each ends at an `Idempotency` seam. */

class ReadDto {
  @KeyText({ maxLength: 24 }) readId!: string;
}

class NoteDto {
  @KeyText({ maxLength: 24 }) note!: string;
}

interface ReaderShape {
  readonly view?: FileView;
  readonly input?: Readonly<Record<string, DtoClass>>;
  readonly output?: DtoClass;
}

/** An agent that reads files of `allowedMediaTypes` alone: the bundle's, when `input` names no other. */
const reader = (
  name: string,
  allowedMediaTypes: readonly string[],
  { view = FileView.Original, input = { bundle: BundleDto }, output = ReadDto }: ReaderShape = {},
): Class => {
  @Agent({
    name,
    description: "Reads the bundle",
    prompt: inline("Read the files."),
    model: "local/reader",
    input,
    output,
    files: ModelFiles.of({ views: [view], allowedMediaTypes }),
  })
  class ReaderAgent {}
  return ReaderAgent;
};

const PdfAgent = reader("chaos-pdf-agent", ["application/pdf"]);
const CsvAgent = reader("chaos-csv-agent", ["text/csv"]);
const RedactedAgent = reader("chaos-redacted-agent", ["image/png"], { view: FileView.Redacted });
const TranscribedAgent = reader("chaos-heard-agent", ["audio/mpeg"], {
  view: FileView.Transcription,
});

@Action({
  name: "chaos-file-read-action",
  description: "Records the reading",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { read: ReadDto },
  output: ReadDto,
})
export class RecordAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly read: ReadDto }): Promise<ReadDto> {
    const { result } = await this.idempotency.runOnce({
      name: "record",
      ttl: hours(1),
      execute: () => ({ readId: input.read.readId }),
    });
    return result;
  }
}

@WorkflowStart({ name: "chaos-files-workflow-start", description: "A bundle", input: BundleDto })
class FilesStart {}

@WorkflowFinish({
  name: "chaos-files-workflow-finish",
  description: "The reading",
  output: ReadDto,
})
class FilesFinish {}

@Router({
  name: "chaos-files-router",
  description: "Which reader",
  decidedBy: DecidedBy.Model,
  prompt: inline("Choose."),
  model: "local/reader",
  input: { bundle: BundleDto },
  routes: [
    { prompt: "A document", target: PdfAgent },
    { prompt: "A table", target: CsvAgent },
  ],
})
class FilesRouter {}

type Flow = Parameters<typeof Workflow>[0]["flow"];

/** The workflow of `flow`, and the application of it alone. */
const filesApplication = (
  name: string,
  flow: Flow,
): { readonly application: Class; readonly workflow: Class } => {
  @FilePolicy({ ttl: hours(24), name: `${name}-file-policy` })
  class ChaosFilePolicy {}

  @Workflow({
    name: `${name}-workflow`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    defaults: { models: { maxTokens: 1000 } },
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    filePolicy: ChaosFilePolicy,
    flow,
  })
  class FilesWorkflow {}

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [FilesWorkflow],
    providers: [InMemoryFileRepository],
    budgets: TEST_BUDGETS,
  })
  class FilesApplication {}
  return { application: FilesApplication, workflow: FilesWorkflow };
};

const oneReader = (name: string, agent: Class) =>
  filesApplication(name, [
    onStart(FilesStart).toAgent(agent).toAction(RecordAction).toFinish(FilesFinish),
  ]);

export const pdfFiles = oneReader("chaos-pdf", PdfAgent);
export const redactedFiles = oneReader("chaos-redacted", RedactedAgent);
export const transcribedFiles = oneReader("chaos-heard", TranscribedAgent);

class ScanDto {
  @Nested(FileDto, { prompt: "the scan" })
  scan!: FileDto;
}

@Agent({
  name: "chaos-scanning-agent",
  description: "Makes a file",
  prompt: inline("Make a scan."),
  model: "local/reader",
  input: { note: NoteDto },
  output: ScanDto,
  files: ModelFiles.of({ answerFiles: AnswerFiles.Any }),
})
class ScanningAgent {}

const ScanAgent = reader("chaos-scan-agent", ["image/png"], { input: { scan: ScanDto } });

@WorkflowStart({ name: "chaos-note-workflow-start", description: "A note", input: NoteDto })
class NoteStart {}

/** A file that a model gives, which a later agent reads. */
export const answeredFiles = filesApplication("chaos-answered", [
  onStart(NoteStart)
    .toAgent(ScanningAgent)
    .toAgent(ScanAgent)
    .toAction(RecordAction)
    .toFinish(FilesFinish),
]);

/** Two readers of one DTO, each on its own route, that share no type. */
export const routedFiles = filesApplication("chaos-routed", [
  onStart(FilesStart)
    .toRouter(FilesRouter)
    .onRoute(toAgent(PdfAgent).toAction(RecordAction))
    .onRoute(toAgent(CsvAgent).toAction(RecordAction)),
  onAction(RecordAction).toFinish(FilesFinish),
]);

const NotingAgent = reader("chaos-noting-agent", ["application/pdf"], { output: NoteDto });
const NotedAgent = reader("chaos-noted-agent", ["text/csv"], {
  input: { bundle: BundleDto, note: NoteDto },
});

/** Two readers of one DTO, one after the other, that share no type: no file goes through both. */
export const chainedFiles = filesApplication("chaos-chained", [
  onStart(FilesStart)
    .toAgent(NotingAgent)
    .toAgent(NotedAgent)
    .toAction(RecordAction)
    .toFinish(FilesFinish),
]);

const ReturningAgent = reader("chaos-returning-agent", ["image/png"], { output: ScanDto });

/** An agent that hands back a file it was shown, by its number. */
export const returnedFiles = filesApplication("chaos-returned", [
  onStart(FilesStart)
    .toAgent(ReturningAgent)
    .toAgent(ScanAgent)
    .toAction(RecordAction)
    .toFinish(FilesFinish),
]);

class AskDto {
  @Nested(FileDto, { prompt: "the scan", optional: true })
  scan?: FileDto;

  @KeyText({ maxLength: 24 }) askId!: string;
}

/** It cannot be without its file: the answer goes without the cover. */
class CoverDto {
  @Nested(FileDto, { prompt: "the scan" })
  scan!: FileDto;
}

/** It can: the answer keeps its chapters, each without a file. */
class ChapterDto {
  @KeyText({ maxLength: 24 }) chapterId!: string;

  @Nested(FileDto, { prompt: "the scan", optional: true })
  scan?: FileDto;
}

class GivenDto {
  @Nested(FileDto, { prompt: "the scan", optional: true })
  scan?: FileDto;

  @List(FileDto, { prompt: "more scans", optional: true, minItems: 1 })
  pages?: FileDto[];

  @Nested(CoverDto, { prompt: "the cover", optional: true })
  cover?: CoverDto;

  @List(ChapterDto, { prompt: "the chapters", minItems: 1 })
  chapters!: ChapterDto[];

  @KeyText({ maxLength: 24 }) givenId!: string;
}

@WorkflowStart({ name: "chaos-ask-workflow-start", description: "An ask", input: AskDto })
class AskStart {}

@WorkflowFinish({ name: "chaos-given-workflow-finish", description: "Given", output: GivenDto })
class GivenFinish {}

const GivingAgent = reader("chaos-giving-agent", ["image/png"], {
  input: { ask: AskDto },
  output: GivenDto,
});

/** The file may be missing from the question, and then from the answer. */
export const optionalFiles = filesApplication("chaos-optional", [
  onStart(AskStart).toAgent(GivingAgent).toFinish(GivenFinish),
]);
