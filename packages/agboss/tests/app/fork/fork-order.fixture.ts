import { DatabaseSync } from "node:sqlite";
import { Application } from "../../../src/application/application.js";
import type { ChannelAsk } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { Bool, File, FileDto, Integer, Text } from "../../../src/dto/index.js";
import {
  Action,
  Agent,
  Channel,
  ExecutionContext,
  ExternalTask,
  FilePolicy,
  FileView,
  Idempotency,
  Injectable,
  inline,
  ModelFiles,
  OutboundRecovery,
  PiiAction,
  PiiFileAction,
  PiiKind,
  PiiPolicy,
  Reconciliation,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../../src/rag/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { Window2Memory } from "../../helpers/window-memory.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1621 — an order that is charged, approved by a person and answered by an agent with tools, a knowledge base and a
 * memory, on SQLite stores: what the source did is counted in `did`, so a fork that did it again shows.
 */

export const did = { charges: 0, labels: 0, notes: 0, prices: 0, searches: 0, asks: 0 };

/** The id of every pause a manager was asked, in order. */
export const pauseIds: string[] = [];

export function resetDid(): void {
  pauseIds.length = 0;
  for (const key of Object.keys(did) as (keyof typeof did)[]) did[key] = 0;
}

export const EMAIL = "ann.smith@example.com";
export const CARD_HOLDER = "Ann Margaret Smith";

export class ForkOrderDto {
  @Text({ prompt: "the order's id" })
  orderId!: string;

  @Text({ prompt: "what the customer wrote" })
  note!: string;

  @Text({ prompt: "the card holder", sensitive: PiiAction.tokenize(), optional: true })
  holder?: string;

  @File({ prompt: "a photo of the goods", optional: true })
  photo?: FileDto;
}

/** Who asks: shown masked in every record. */
export class ForkOrderContext extends ExecutionContext {
  @Text({ sensitive: PiiAction.tokenize(), optional: true })
  user_id?: string;
}

export class ForkChargeDto {
  @Text({ prompt: "the receipt" })
  receiptId!: string;
}

export class ForkApprovalDto {
  @Bool({ prompt: "whether the order goes on" })
  approved!: boolean;
}

export class ForkAnswerDto {
  @Text({ prompt: "the answer" })
  text!: string;
}

export class ForkQueryDto {
  @Text({ prompt: "what to look for" })
  query!: string;
}

export class ForkPriceDto {
  @Integer({ prompt: "the price" })
  price!: number;
}

interface Receipt {
  receiptId: string;
}

@PiiPolicy({
  name: "fork-email-pii-policy",
  files: PiiFileAction.AllowOriginal,
  description: "Hides e-mail addresses in what is stored and reported",
  rules: [PiiKind.Email.tokenize()],
})
export class ForkEmailPiiPolicy {}

const NO_LOOKUP = OutboundRecovery.permanentLookup<Receipt>(() =>
  Reconciliation.unknown("nothing is left pending here"),
);

/** Charges the order under its business key, and prints its label under the step's own. */
@Action({
  name: "charge-order-action",
  description: "Charges the order once and prints its label",
  effect: "idempotent",
  timeout: hours(1),
  input: { order: ForkOrderDto },
  output: ForkChargeDto,
  deps: [Idempotency],
})
export class ChargeOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute({ order }: { readonly order: Tracked<ForkOrderDto> }): Promise<ForkChargeDto> {
    const call = { timeout: minutes(2), ttl: hours(48), recovery: NO_LOOKUP };
    const { result } = await this.idempotency.sendOnce<{ orderId: string }, Receipt>({
      ...call,
      name: "charge",
      key: `order:${order.orderId}`,
      target: "payments",
      operation: "charge",
      request: { orderId: order.orderId },
      send: () => ({ receiptId: `charge-${String((did.charges += 1))}` }),
    });
    await this.idempotency.sendOnce<{ orderId: string }, Receipt>({
      ...call,
      name: "label",
      target: "printer",
      operation: "print",
      request: { orderId: order.orderId },
      send: () => ({ receiptId: `label-${String((did.labels += 1))}` }),
    });
    return result;
  }
}

@ExternalTask({
  name: "approve-order-external-task",
  description: "Asks a manager to approve the order",
  input: ForkOrderDto,
  output: ForkApprovalDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(2),
})
export class ApproveOrderExternalTask {}

@Channel({
  name: "approve-order-channel",
  description: "Asks the manager",
  target: ApproveOrderExternalTask,
  ttl: days(2),
})
export class ApproveOrderChannel {
  send({
    pauseId,
  }: ChannelAsk<ApproveOrderExternalTask>): Promise<ChannelOutcome<ApproveOrderExternalTask>> {
    did.asks += 1;
    pauseIds.push(pauseId);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Rag({
  name: "fork-policy-rag",
  description: "The shop's policies",
  scope: RagScope.Shared,
  topK: 1,
})
export class ForkPolicyRag extends RagSource {
  protected retrieve(query: string): RagRetrieval {
    did.searches += 1;
    return { results: [{ source: "policy.md", text: `policy ${String(did.searches)}: ${query}` }] };
  }
}

@Injectable({ effect: "reads" })
export class ForkPrices {
  find(): number {
    return 10 + (did.prices += 1);
  }
}

@Tool({
  name: "fork-price-tool",
  description: "Looks a price up",
  effect: "read-only",
  input: ForkQueryDto,
  output: ForkPriceDto,
  deps: [ForkPrices],
})
export class ForkPriceTool {
  constructor(private readonly prices: ForkPrices) {}

  execute(): ForkPriceDto {
    return { price: this.prices.find() };
  }
}

@Tool({
  name: "fork-policy-tool",
  description: "Searches the policies",
  effect: "read-only",
  input: ForkQueryDto,
  output: ForkAnswerDto,
  deps: [ForkPolicyRag],
})
export class ForkPolicyTool {
  constructor(private readonly policies: ForkPolicyRag) {}

  async execute({ query }: ForkQueryDto): Promise<ForkAnswerDto> {
    const { results } = await this.policies.search(query);
    return { text: results.map((one) => one.text).join("\n") };
  }
}

@Injectable({ effect: "writes-external" })
export class ForkNotebook {
  write(): void {
    did.notes += 1;
  }
}

@Tool({
  name: "fork-note-tool",
  description: "Writes a note to the customer's file",
  effect: "at-least-once",
  reason: "a second note is harmless",
  input: ForkQueryDto,
  output: ForkAnswerDto,
  deps: [ForkNotebook],
})
export class ForkNoteTool {
  constructor(private readonly notebook: ForkNotebook) {}

  execute({ query }: ForkQueryDto): ForkAnswerDto {
    this.notebook.write();
    return { text: `noted: ${query}` };
  }
}

@Agent({
  name: "answer-order-agent",
  description: "Answers the customer",
  prompt: inline("Answer the customer."),
  model: "test/answer",
  memory: Window2Memory,
  files: ModelFiles.of({ views: [FileView.Original] }),
  tools: [ForkPriceTool, ForkPolicyTool, ForkNoteTool],
  input: { order: ForkOrderDto, charge: ForkChargeDto, approval: ForkApprovalDto },
  output: ForkAnswerDto,
})
export class AnswerOrderAgent {}

@WorkflowStart({ name: "fork-order-workflow-start", description: "An order", input: ForkOrderDto })
export class ForkOrderStart {}

@WorkflowFinish({
  name: "fork-order-workflow-finish",
  description: "The answer",
  output: ForkAnswerDto,
})
export class ForkOrderFinish {}

@FilePolicy({ name: "fork-order-file-policy", ttl: days(7) })
export class ForkOrderFilePolicy {}

@Workflow({
  name: "fork-order-workflow",
  filePolicy: ForkOrderFilePolicy,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 }, tools: { maxToolCalls: 5 } },
  flow: [
    onStart(ForkOrderStart)
      .toAction(ChargeOrderAction)
      .toExternalTask(ApproveOrderExternalTask)
      .toAgent(AnswerOrderAgent)
      .toFinish(ForkOrderFinish),
  ],
})
export class ForkOrderWorkflow {}

@ExternalTask({
  name: "confirm-order-external-task",
  description: "Asks a manager to confirm what another approved",
  input: ForkApprovalDto,
  output: ForkAnswerDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(2),
})
export class ConfirmOrderExternalTask {}

@Channel({
  name: "confirm-order-channel",
  description: "Asks the second manager",
  target: ConfirmOrderExternalTask,
  ttl: days(2),
})
export class ConfirmOrderChannel {
  send({
    pauseId,
  }: ChannelAsk<ConfirmOrderExternalTask>): Promise<ChannelOutcome<ConfirmOrderExternalTask>> {
    pauseIds.push(pauseId);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@WorkflowStart({ name: "ask-order-workflow-start", description: "Asks", input: ForkOrderDto })
export class AskOrderStart {}
@WorkflowFinish({
  name: "ask-order-workflow-finish",
  description: "What was said",
  output: ForkApprovalDto,
})
export class AskOrderFinish {}
/** The child: its approval is in no step of its parent. */
@Workflow({
  name: "ask-order-workflow",
  filePolicy: ForkOrderFilePolicy,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(AskOrderStart).toExternalTask(ApproveOrderExternalTask).toFinish(AskOrderFinish)],
})
export class AskOrderWorkflow {}

@WorkflowStart({ name: "fork-twice-workflow-start", description: "Twice", input: ForkOrderDto })
export class ForkTwiceStart {}
@WorkflowFinish({
  name: "fork-twice-workflow-finish",
  description: "What the second said",
  output: ForkAnswerDto,
})
export class ForkTwiceFinish {}
@Workflow({
  name: "fork-twice-workflow",
  filePolicy: ForkOrderFilePolicy,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ForkTwiceStart)
      .toWorkflow(AskOrderWorkflow)
      .toExternalTask(ConfirmOrderExternalTask)
      .toFinish(ForkTwiceFinish),
  ],
})
export class ForkTwiceWorkflow {}

@Application({
  name: "fork-order-application",
  executionContext: ForkOrderContext,
  modelProvider: TestModelProvider,
  retention: { executionRecords: hours(24) },
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [ForkOrderWorkflow, ForkTwiceWorkflow],
  providers: [ApproveOrderChannel, ConfirmOrderChannel],
  budgets: TEST_BUDGETS,
  piiPolicies: [ForkEmailPiiPolicy],
})
export class ForkOrderApplication {}

/** The same, keeping no history: the checkpoint is the only thing a fork can read. */
@Application({
  name: "fork-order-unkept-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [ForkOrderWorkflow, ForkTwiceWorkflow],
  providers: [ApproveOrderChannel, ConfirmOrderChannel],
  budgets: TEST_BUDGETS,
  piiPolicies: [ForkEmailPiiPolicy],
})
export class ForkOrderUnkeptApplication {}

export const ORDER = { orderId: "7", note: `reach me at ${EMAIL}`, holder: CARD_HOLDER };

/** An order with nothing a mask hides: a live fork needs its real values. */
export const PLAIN_ORDER = { orderId: "7", note: "ring twice" };

const isOfTheLedger = (table: string): boolean => table.startsWith("cost_ledger");
// #1664: the reflection recorder counts a run's pauses and holds asynchronously after execute returns
const isOfReflection = (table: string): boolean =>
  table === "agboss_reflection_counted_runs" || table === "agboss_reflection_rollups";

/** The rows of `store` outside the spend ledger and async reflection rollups, which a fork or the background recorder writes. */
export const rowsOf = (
  store: Record<string, readonly string[]>,
): Record<string, readonly string[]> =>
  Object.fromEntries(
    Object.entries(store).filter(([table]) => !isOfTheLedger(table) && !isOfReflection(table)),
  );

/** The spend rows of `store` that belong to one execution. */
export const spendOf = (
  store: Record<string, readonly string[]>,
  executionId: string,
): readonly string[] =>
  Object.entries(store)
    .filter(([table]) => isOfTheLedger(table))
    .flatMap(([, rows]) => rows.filter((row) => row.includes(`"${executionId}"`)));

/** Every row of every table of the file, as text by table: what a comparison before and after sees. */
export function storeOf(path: string): Record<string, readonly string[]> {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        database
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          .map((row) =>
            JSON.stringify(row, (_, value: unknown) =>
              value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value,
            ),
          )
          .sort(),
      ]),
    );
  } finally {
    database.close();
  }
}
