import { Text, WorkflowFinishTextDto } from "../../../../../src/dto/index.js";
import {
  Action,
  Agent,
  Application,
  ChildPlacement,
  DatabaseStorage,
  env,
  ExecutionContext,
  ExternalTask,
  Idempotency,
  inline,
  listOf,
  Memory,
  Observer,
  OutboundRecovery,
  PauseRespondent,
  PiiKind,
  PiiPolicy,
  Reconciliation,
  secret,
  SpendRecorder,
  SqliteDriver,
  StepError,
  Tool,
  ToolApproval,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ExecutionResumeEvent,
} from "../../../../../src/index.js";
import {
  ModelCost,
  ModelProvider,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../../../src/models/index.js";
import { days, minutes, seconds, usd } from "../../../../../src/units/index.js";
import { onStart, toAction, toWorkflow } from "../../../../helpers/flow.js";
import { TEST_BUDGETS } from "../../../../flow/fixtures/budgets.js";

/**
 * #1609 — one application, run twice: `write-013.mjs` builds this file against the published `@agboss/core@0.1.3` and
 * keeps the SQLite file it leaves; the test opens a copy of that file with this release. It imports only what 0.1.3 has.
 * Every time to live is `Forever`, and a pause waits as long as one may (five years).
 */

/** What left the process, in order, and what the process does in the middle of a step. */
export const world = {
  effects: [] as string[],
  resumes: [] as string[],
  /** What a step or a payment that hangs told: the writer kills its process there. */
  hanging: [] as string[],
  isHanging: false,
};

const hang = (what: string): Promise<never> => {
  world.hanging.push(what);
  return new Promise<never>(() => undefined);
};

export class NoteDto {
  @Text({ prompt: "a note" })
  text!: string;
}
const note = (text: string): NoteDto => Object.assign(new NoteDto(), { text });

/** What the model ships: the order it reads, or the token of an address. */
const PARCEL = /[a-z-]+-order|<email:[^>]+>/;

/** The model calls the tool once, then answers with what the tool said. */
@ModelProvider({
  name: "shop-model-provider",
  timeout: seconds(30),
  maxStreamDuration: minutes(1),
  model: "shop-model",
  cost: ModelCost.fromResponse(),
})
export class ShopModelProvider implements ModelProviderHandler {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const last = request.messages.at(-1);
    const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const cost = usd(0.01);
    const said = last?.text ?? "";
    if (String(last?.role) === "tool")
      return Promise.resolve({ text: `done: ${said}`, usage, cost });
    return Promise.resolve({
      text: "",
      toolCalls: [
        {
          id: "call-1",
          name: "ship-tool",
          arguments: { text: PARCEL.exec(said)?.[0] ?? "nothing" },
        },
      ],
      usage,
      cost,
    });
  }
}

/** The bank: it carried out every charge it was sent, the ones whose answer was lost too. */
const callBank = (idempotency: Idempotency, name: string, order: string) =>
  idempotency.sendOnce({
    name,
    target: "bank",
    operation: name,
    request: { order },
    timeout: minutes(2),
    ttl: Ttl.Forever,
    send: (): Promise<{ id: string }> => {
      world.effects.push(`${name} ${order}`);
      if (world.isHanging && order.startsWith("lost")) return hang(order);
      return Promise.resolve({ id: `${name}-of-${order}` });
    },
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Reconciliation.completed({ id: `${name}-of-${order}` }),
    ),
  });

const step = { timeout: minutes(5), effect: "idempotent" } as const;
const plain = {
  timeout: minutes(5),
  effect: "at-least-once",
  reason: "a test double: it only says that it ran",
} as const;

@Action({
  ...step,
  name: "refund-action",
  description: "Gives the money back",
  input: { note: NoteDto },
  deps: [Idempotency],
})
class RefundAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(input: { readonly note: NoteDto }): Promise<void> {
    await callBank(this.idempotency, "refund", input.note.text);
  }
}

@Action({
  ...step,
  name: "charge-action",
  description: "Takes the money",
  input: { note: NoteDto },
  deps: [Idempotency, SpendRecorder],
  compensateWith: RefundAction,
})
class ChargeAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly spend: SpendRecorder,
  ) {}
  async execute(input: { readonly note: NoteDto }): Promise<void> {
    await callBank(this.idempotency, "charge", input.note.text);
    this.spend.record({ service: "bank", cost: usd(0.25) });
  }
}

/** A step that only says that it ran; its process may die in it. */
@Action({
  ...plain,
  name: "pack-action",
  description: "Packs the parcel",
  input: { note: NoteDto },
  deps: [ExecutionContext],
})
class PackAction {
  constructor(private readonly execution: ExecutionContext) {}
  execute(input: { readonly note: NoteDto }): Promise<void> {
    if (world.isHanging && input.note.text.startsWith("killed")) return hang(input.note.text);
    world.effects.push(`pack ${input.note.text} in ${this.execution.step.nodeId}`);
    return Promise.resolve();
  }
}

@Action({ ...plain, name: "break-action", description: "Always fails", input: { note: NoteDto } })
class BreakAction {
  execute(): Promise<void> {
    return Promise.reject(new Error("the scale is broken"));
  }
}

@Action({
  ...plain,
  name: "count-action",
  description: "Counts the parcels",
  input: { notes: listOf(NoteDto) },
  output: NoteDto,
})
class CountAction {
  execute(input: { readonly notes: readonly NoteDto[] }): Promise<NoteDto> {
    world.effects.push(`count ${String(input.notes.length)}`);
    return Promise.resolve(note(`${String(input.notes.length)} parcels`));
  }
}

@ToolApproval({
  name: "ship-tool-approval",
  description: "The owner approves the shipment",
  respondent: PauseRespondent.Owner,
  timeout: days(1825),
})
class ShipApproval {}

@Tool({
  name: "ship-tool",
  description: "Ships the parcel",
  effect: "at-least-once",
  reason: "a test double: it only says that it ran",
  approval: ShipApproval,
  input: NoteDto,
  output: NoteDto,
})
class ShipTool {
  execute(input: NoteDto): Promise<NoteDto> {
    world.effects.push(`ship ${input.text}`);
    return Promise.resolve(note(`shipped ${input.text}`));
  }
}

@Agent({
  name: "shipper-agent",
  description: "Ships what was paid",
  prompt: inline("Ship it."),
  tools: [ShipTool],
  input: { note: NoteDto },
})
class ShipperAgent {}

@ExternalTask({
  name: "confirm-external-task",
  description: "Asks whether to go on",
  input: NoteDto,
  output: NoteDto,
  respondent: PauseRespondent.Owner,
  timeout: days(1825),
})
class ConfirmTask {}

const startOf = (name: string, input: unknown = NoteDto) => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: name, input: input as never })
  class Start {}
  return Start;
};
const finishOf = (name: string, output: unknown = NoteDto) => {
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: name, output: output as never })
  class Finish {}
  return Finish;
};

@Memory({
  name: "shop-memory",
  description: "All of it",
  ttl: Ttl.Forever,
  uncompactedTurns: 3,
  // since 0.1.4: `write-013.mjs` takes this line out for 0.1.3, which refuses an option it does not know
  keptHistory: { maxTurns: 1000 },
})
class ShopMemory {}

const settings = {
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  memory: ShopMemory,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 4 } },
} as const;

/** Paid (undoable), then an agent whose tool call a person approves. */
export const OrderStart = startOf("order");
@Workflow({
  ...settings,
  name: "order-workflow",
  flow: [
    onStart(OrderStart)
      .toAction(ChargeAction)
      .toAction(PackAction)
      .toAgent(ShipperAgent)
      .toFinish(finishOf("order", WorkflowFinishTextDto)),
  ],
})
class OrderWorkflow {}

/** The shipping alone: no call leaves the system, so it runs under a `piiSecret` too (#1763). */
export const ShipStart = startOf("ship");
@Workflow({
  ...settings,
  name: "ship-workflow",
  flow: [
    onStart(ShipStart).toAgent(ShipperAgent).toFinish(finishOf("ship", WorkflowFinishTextDto)),
  ],
})
class ShipWorkflow {}

@Workflow({
  ...settings,
  name: "parcel-workflow",
  flow: [
    onStart(startOf("parcel"))
      .toAction(ChargeAction)
      .toAction(PackAction)
      .toFinish(finishOf("parcel")),
  ],
})
class ParcelWorkflow {}

@Workflow({
  ...settings,
  name: "broken-workflow",
  flow: [
    onStart(startOf("broken"))
      .toAction(ChargeAction)
      .toAction(BreakAction)
      .toFinish(finishOf("broken")),
  ],
})
class BrokenWorkflow {}

@Workflow({
  ...settings,
  name: "asking-workflow",
  flow: [
    onStart(startOf("asking"))
      .toWorkflow(ParcelWorkflow)
      .toExternalTask(ConfirmTask)
      .toFinish(finishOf("asking")),
  ],
})
class AskingWorkflow {}

/** A child that ended, one that failed and was handled, one that waits for a person. */
export const TreeStart = startOf("tree");
const TreeFinish = finishOf("tree");
@Workflow({
  ...settings,
  name: "tree-workflow",
  flow: [
    onStart(TreeStart)
      .toWorkflow(ParcelWorkflow)
      .toWorkflow(BrokenWorkflow)
      .onError(StepError, toAction(PackAction).toWorkflow(AskingWorkflow).toFinish(TreeFinish))
      .toFinish(TreeFinish),
  ],
})
class TreeWorkflow {}

/** A child that any instance runs: it goes through the queue of children. */
@Workflow({
  ...settings,
  name: "far-parcel-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(startOf("far-parcel"))
      .toAction(ChargeAction)
      .toAction(PackAction)
      .toExternalTask(ConfirmTask)
      .toFinish(finishOf("far-parcel")),
  ],
})
class FarParcelWorkflow {}

export const FarStart = startOf("far");
@Workflow({
  ...settings,
  name: "far-workflow",
  flow: [onStart(FarStart).toWorkflow(FarParcelWorkflow).toFinish(finishOf("far"))],
})
class FarWorkflow {}

/** One child for each parcel, then a count of them. */
export const ParcelsStart = startOf("parcels", listOf(NoteDto));
@Workflow({
  ...settings,
  name: "parcels-workflow",
  flow: [
    onStart(ParcelsStart)
      .forEachItem(toWorkflow(ParcelWorkflow), { takeFirst: 4, maxConcurrency: 1 })
      .join()
      .toAction(CountAction)
      .toExternalTask(ConfirmTask)
      .toFinish(finishOf("parcels")),
  ],
})
class ParcelsWorkflow {}

/** A run that fails after it paid. */
export const FailingStart = startOf("failing");
@Workflow({
  ...settings,
  name: "failing-workflow",
  flow: [onStart(FailingStart).toWorkflow(BrokenWorkflow).toFinish(finishOf("failing"))],
})
class FailingWorkflow {}

@Observer()
class ShopLog {
  onExecutionResume(event: ExecutionResumeEvent): void {
    world.resumes.push(event.reason);
  }
}

const application = {
  version: "1.0.0",
  modelProvider: ShopModelProvider,
  providers: [ShopModelProvider],
  observers: [ShopLog],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(36_500) },
} as const;
const storage = {
  driver: SqliteDriver({ path: env("SHOP_013_PATH") }),
  auditLogTtl: Ttl.Forever,
  ledgerEntriesTtl: Ttl.Forever,
  idempotencySecret: secret("SHOP_013_KEYS"),
} as const;

@DatabaseStorage({ ...storage, name: "shop-storage" })
class ShopStorage {}
@Application({
  ...application,
  name: "shop-application",
  workflows: [OrderWorkflow, TreeWorkflow, ParcelsWorkflow, FarWorkflow, FailingWorkflow],
  storage: ShopStorage,
})
export class ShopApplication {}

@PiiPolicy({
  name: "email-pii-policy",
  description: "A model reads a token for an address",
  rules: [PiiKind.Email.tokenize()],
})
class EmailPolicy {}
@DatabaseStorage({ ...storage, name: "sealed-storage", piiSecret: secret("SHOP_013_PII") })
class SealedStorage {}
@Application({
  ...application,
  name: "sealed-application",
  workflows: [ShipWorkflow],
  storage: SealedStorage,
  piiPolicies: [EmailPolicy],
})
export class SealedApplication {}

/** What the two applications read from the process, on the file at `path`; the keys are the ones the files were written with. */
export const environmentAt = (path: string): Readonly<Record<string, string>> => ({
  SHOP_013_PATH: path,
  SHOP_013_KEYS: "a test's idempotency key, of no use elsewhere",
  SHOP_013_PII: "a test's personal data key, of no use elsewhere",
});
