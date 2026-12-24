/**
 * #1763: an agent that pays with a tool whose answer has files and searches; after the payment a hook, a guardrail, a file or the
 * file store fails, as the test says. A step that failed for it would pay again behind its `.onError`.
 */
import {
  Action,
  Agent,
  GuardrailVerdict,
  Injectable,
  inline as inlinePrompt,
  InputGuardrail,
  Observer,
  Tool,
  ToolCallDecision,
  ToolInterceptor,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type GuardrailContent,
  type ToolCallResultContext,
} from "../../src/index.js";
import { Rag } from "../../src/components/decorators.js";
import { RagSource } from "../../src/rag/rag-source.js";
import { RagScope, type RagRetrieval } from "../../src/rag/types.js";
import { Application } from "../../src/application/application.js";
import { FileDto } from "../../src/dto/standard/file.js";
import {
  List,
  Nested,
  Text,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../src/dto/index.js";
import { FilePolicy } from "../../src/files/file-policy.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import type { ToolAnswerWithheldEvent } from "../../src/flow/observers/audit-log.js";
import type { FileKey, NewFile } from "../../src/infrastructure/file.repository.js";
import { IN_MEMORY_DATABASE } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, megabytes, seconds } from "../../src/units/index.js";
import { inline } from "../files/reader.factory.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toAction } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";

/** What is in the payment's answer, its files and what the tool read, and must be nowhere. */
export const PAYER = "alice-payer@example.com";

/** What fails once the payment is made. */
export type Failing =
  | "nothing"
  | "hook"
  | "hook-shape"
  | "hook-blocks"
  | "guardrail"
  | "wrong-output"
  | "unknown-file"
  | "wrong-digest"
  | "unreadable-output"
  | "too-many-files"
  | "store"
  | "second-save"
  | "lost-later";

/** What was paid, saved and told. */
export const desk = {
  fails: "nothing" as Failing,
  /** What the hook on the answer does besides. */
  onAnswer: undefined as (() => Promise<unknown>) | undefined,
  paid: [] as string[],
  saved: [] as NewFile[],
  withheld: [] as ToolAnswerWithheldEvent[],
  reset(): void {
    for (const list of [this.paid, this.saved, this.withheld]) list.length = 0;
    this.fails = "nothing";
    this.onAnswer = undefined;
  },
};

/** A PDF over what a descriptor may hold inline, so that it goes to the store. */
export const scanOf = (name: string): FileDto =>
  inline(
    Buffer.from(`%PDF-1.7 ${name} ${PAYER} ${"x".repeat(70_000)}`),
    "application/pdf",
    `${name}.pdf`,
  );

const filesOf = (fails: Failing): FileDto[] => {
  if (fails === "unknown-file")
    return [
      {
        ...{ mediaType: "application/pdf", fileId: "nobody.1" },
        ...{ sha256: "a".repeat(64), sizeBytes: 9 },
      },
    ];
  if (fails === "wrong-digest") return [Object.assign(scanOf("a"), { sha256: "a".repeat(64) })];
  const names = { "too-many-files": ["a", "b", "c"], "second-save": ["a", "b"] };
  const listed = fails in names ? names[fails as keyof typeof names] : ["a"];
  return listed.map(scanOf);
};

@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class FailingFileRepository extends InMemoryFileRepository {
  override async save(file: NewFile): Promise<void> {
    if (desk.fails === "store" || (desk.fails === "second-save" && desk.saved.length === 1))
      throw new Error(`cannot write the scan of ${PAYER}`);
    await super.save(file);
    desk.saved.push(file);
  }

  override findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    return desk.fails === "lost-later" ? Promise.resolve(undefined) : super.findBytes(key);
  }
}

@Rag({ name: "receipts-rag", description: "Receipts", scope: RagScope.Tenant, topK: 2 })
export class ReceiptsRag extends RagSource {
  protected override retrieve(): Promise<RagRetrieval> {
    return Promise.resolve({
      results: [
        { text: `the first receipt of ${PAYER}`, source: "receipts-1.md" },
        { text: "the second receipt", source: `${PAYER}.md` },
      ],
    });
  }
}

export class OrderDto {
  @Text({ prompt: "the amount" })
  amount!: string;
}

export class PaidDto {
  @Text()
  receipt!: string;

  @List(FileDto, { prompt: "the scans" })
  scans!: FileDto[];
}

@Tool({
  name: "pay-tool",
  description: "Pays",
  effect: "at-least-once",
  reason: "a repeat pays again: what the tests look for",
  input: OrderDto,
  output: PaidDto,
  deps: [ReceiptsRag],
})
export class PayTool {
  constructor(private readonly receipts: ReceiptsRag) {}

  async execute(): Promise<PaidDto> {
    desk.paid.push("tool");
    await this.receipts.search(`what did ${PAYER} pay`);
    const paid = { receipt: `paid by ${PAYER}`, scans: filesOf(desk.fails) };
    if (desk.fails === "wrong-output") Object.assign(paid, { receipt: 7, [PAYER]: "seven" });
    if (desk.fails === "unreadable-output")
      Object.defineProperty(paid, "receipt", {
        get: () => {
          throw new Error(`the receipt of ${PAYER} is closed`);
        },
      });
    return paid;
  }
}

@ToolInterceptor({ name: "stamping-interceptor", description: "Stamps what a tool gave" })
export class StampingInterceptor {
  async afterAnyTool(call: ToolCallResultContext): Promise<unknown> {
    await desk.onAnswer?.();
    if (desk.fails === "hook") throw new TypeError(`no stamp for ${PAYER}`);
    if (desk.fails === "hook-shape") return { payer: PAYER };
    if (desk.fails === "hook-blocks") return ToolCallDecision.block("not on a holiday");
    return call.output;
  }
}

@InputGuardrail({
  name: "scans-guardrail",
  description: "Reads the scans",
  refusal: "Not these scans.",
})
export class ScansGuardrail {
  check({ files }: GuardrailContent): GuardrailVerdict {
    if (desk.fails === "guardrail" && files.length > 0) throw new Error(`cannot read ${PAYER}`);
    return GuardrailVerdict.passed();
  }
}

@Agent({
  name: "desk-agent",
  description: "Pays an order",
  prompt: inlinePrompt("Pay the order."),
  model: "local/desk",
  tools: [PayTool],
  guardrails: [ScansGuardrail],
  toolInterceptors: [StampingInterceptor],
  files: ModelFiles.of({
    sources: [FileSource.ToolResults],
    views: [FileView.Original],
    maxFiles: 2,
    maxFileSize: megabytes(1),
    maxTotalFileSize: megabytes(4),
  }),
})
export class DeskAgent {}

@Action({
  name: "backup-desk-action",
  description: "Pays elsewhere",
  effect: "at-least-once",
  reason: "a repeat pays again: what the tests look for",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class BackupDeskAction {
  execute(): Promise<WorkflowFinishTextDto> {
    desk.paid.push("backup");
    return Promise.resolve({ text: "paid elsewhere" });
  }
}

@WorkflowStart({
  name: "desk-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class DeskStart {}

@WorkflowFinish({
  name: "desk-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
export class DeskFinish {}

@FilePolicy({ ttl: hours(24), name: "desk-file-policy" })
class DeskFilePolicy {}

@Workflow({
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  filePolicy: DeskFilePolicy,
  defaults: {
    actions: { timeout: seconds(30) },
    models: { maxTokens: 1000, temperature: 0 },
    tools: { maxToolCalls: 3 },
  },
  flow: [
    onStart(DeskStart)
      .toAgent(DeskAgent)
      .onError(Error, toAction(BackupDeskAction).toFinish(DeskFinish))
      .toFinish(DeskFinish),
  ],
})
export class DeskWorkflow {}

@Observer()
export class DeskObserver {
  onToolAnswerWithheld(event: ToolAnswerWithheldEvent): void {
    desk.withheld.push(event);
  }
}

const settings = {
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [DeskWorkflow],
  observers: [DeskObserver],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(7) },
};

@Application({
  ...settings,
  name: "desk-application",
  providers: [RecordingLogger, FailingFileRepository],
})
export class DeskApplication {}

/** The same with no file store: nothing takes a file over the inline cap. */
@Application({ ...settings, name: "storeless-desk-application", providers: [RecordingLogger] })
export class StorelessDeskApplication {}
