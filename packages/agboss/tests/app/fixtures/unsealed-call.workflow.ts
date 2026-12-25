/**
 * #1763 — one order paid under a business key, then met again by every kind of step after the PII key that sealed the
 * payment was lost: a plain step with a side path, a step that catches the error itself, an agent's tool, an undo, a
 * child workflow and a parallel branch. `paid` is what reached the gateways, `ran` the steps that went on.
 */
import {
  Action,
  Agent,
  Application,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  StepError,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, skip, toAction, toFinish } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

export const paid: string[] = [];
export const ran: string[] = [];

/** Sends `target`'s payment of the order once under the order's business key. */
const pay = (idempotency: Idempotency, target: string) =>
  idempotency.sendOnce({
    name: target,
    key: "order:42",
    target,
    request: { order: 42 },
    timeout: seconds(5),
    ttl: Ttl.Forever,
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Promise.resolve(Reconciliation.unknown("not asked")),
    ),
    send: () => {
      paid.push(target);
      return Promise.resolve({ id: `${target}-1` });
    },
  });

const base = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
} as const;

@Action({ ...base, name: "primary-pay-action", description: "Pays the order", deps: [Idempotency] })
export class PrimaryPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "primary");
  }
}

@Action({ ...base, name: "backup-pay-action", description: "Pays elsewhere", deps: [Idempotency] })
export class BackupPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "backup");
  }
}

/** The component's own fallback: the first payment's error caught, the second gateway asked. */
@Action({ ...base, name: "fallback-pay-action", description: "Pays, or else", deps: [Idempotency] })
export class FallbackPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    try {
      await pay(this.idempotency, "primary");
    } catch {
      await pay(this.idempotency, "backup");
    }
  }
}

/** The error caught and answered with one of its own. */
@Action({ ...base, name: "rethrow-pay-action", description: "Pays, or fails", deps: [Idempotency] })
export class RethrowPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "primary")
      .catch(() => {
        throw new Error("the payment failed");
      });
  }
}

/** The error caught and forgotten: the step ends as if the order was paid. */
@Action({ ...base, name: "silent-pay-action", description: "Pays, maybe", deps: [Idempotency] })
export class SilentPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "primary")
      .catch(() => undefined);
  }
}

@Action({ ...base, name: "next-action", description: "What follows a payment" })
export class NextAction {
  execute(): Promise<void> {
    ran.push("next");
    return Promise.resolve();
  }
}

/** What a test does while the booking runs. */
export const booking: { during: (() => Promise<unknown>) | undefined } = { during: undefined };

/** The undo of a booking: a refund sent under the order's key too. */
@Action({
  timeout: seconds(30),
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  name: "refund-action",
  description: "Undoes the booking",
  deps: [Idempotency],
})
export class RefundAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "primary");
    ran.push("refunded");
  }
}

@Action({ ...base, name: "book-action", description: "Books", compensateWith: RefundAction })
export class BookAction {
  async execute(): Promise<void> {
    ran.push("booked");
    await booking.during?.();
  }
}

@Action({ ...base, name: "refusing-action", description: "Fails after the booking" })
export class RefusingAction {
  execute(): Promise<void> {
    return Promise.reject(new Error("refused"));
  }
}

@Tool({
  name: "pay-order-tool",
  description: "Pays the order",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
  deps: [Idempotency],
})
export class PayOrderTool {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(input: WorkflowStartTextDto): Promise<WorkflowStartTextDto> {
    await pay(this.idempotency, "primary");
    return input;
  }
}

@Tool({
  name: "pay-quietly-tool",
  description: "Pays the order, its error answered as a text",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
  deps: [Idempotency],
})
export class PayQuietlyTool {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<WorkflowStartTextDto> {
    const text = await pay(this.idempotency, "primary")
      .then(
        () => "paid",
        () => "not paid, try another way",
      );
    return { text };
  }
}

@Agent({
  name: "payer-agent",
  description: "Pays an order",
  prompt: inline("Pay the order."),
  model: "moonshotai/kimi-k2.6",
  tools: [PayOrderTool, PayQuietlyTool],
  input: { message: WorkflowStartTextDto },
  output: WorkflowStartTextDto,
})
export class PayerAgent {}

const startOf = (name: string) =>
  WorkflowStart({ name: `${name}-workflow-start`, description: name, input: WorkflowStartTextDto });
const finishOf = (name: string) =>
  WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: name,
    output: WorkflowStartTextDto,
  });
const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
} as const;

@startOf("seed")
export class SeedStart {}
@finishOf("seed")
class SeedFinish {}
@Workflow({
  ...settings,
  name: "seed-workflow",
  flow: [
    onStart(SeedStart)
      .toAction(PrimaryPay)
      .toFinish(SeedFinish),
  ],
})
class SeedWorkflow {}

@startOf("side")
export class SideStart {}
@finishOf("side")
class SideFinish {}
@Workflow({
  ...settings,
  name: "side-workflow",
  flow: [
    onStart(SideStart)
      .toAction(PrimaryPay)
      .onError(
        Error,
        toAction(BackupPay)
          .toFinish(SideFinish),
      )
      .toFinish(SideFinish),
  ],
})
class SideWorkflow {}

/** A workflow of one paying step and what follows it, with the backup as the step's side path. */
function stepWorkflow(
  name: string,
  action: Class,
): { readonly start: Class; readonly workflow: Class } {
  @startOf(name)
  class Start {}
  @finishOf(name)
  class Finish {}
  @Workflow({
    ...settings,
    name: `${name}-workflow`,
    flow: [
      onStart(Start)
        .toAction(action)
        .onError(
          Error,
          toAction(BackupPay)
            .toFinish(Finish),
        )
        .toAction(NextAction)
        .toFinish(Finish),
    ],
  })
  class StepWorkflow {}
  return { start: Start, workflow: StepWorkflow };
}
export const fallback = stepWorkflow("fallback", FallbackPay);
export const rethrow = stepWorkflow("rethrow", RethrowPay);
export const silent = stepWorkflow("silent", SilentPay);

@startOf("agent")
export class AgentStart {}
@finishOf("agent")
class AgentFinish {}
@Workflow({
  ...settings,
  name: "agent-workflow",
  flow: [
    onStart(AgentStart)
      .toAgent(PayerAgent)
      .toFinish(AgentFinish),
  ],
})
class AgentWorkflow {}

@startOf("undo")
export class UndoStart {}
@finishOf("undo")
class UndoFinish {}
@Workflow({
  ...settings,
  name: "undo-workflow",
  flow: [
    onStart(UndoStart)
      .toAction(BookAction)
      .toAction(RefusingAction)
      .toFinish(UndoFinish),
  ],
})
class UndoWorkflow {}

/** The undo of the deposit: it needs no stored call, so nothing holds it. */
@Action({
  timeout: seconds(30),
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  name: "return-deposit-action",
  description: "Undoes the deposit",
})
class ReturnDepositAction {
  execute(): void {
    ran.push("deposit returned");
  }
}

@Action({
  ...base,
  name: "deposit-action",
  description: "Takes a deposit before the parallel part",
  compensateWith: ReturnDepositAction,
})
class DepositAction {
  execute(): void {
    ran.push("deposit");
  }
}

/** A finished deposit in a child workflow: still open in the parent, outside the failing join's undo. */
@startOf("deposit")
class DepositStart {}
@finishOf("deposit")
class DepositFinish {}
@Workflow({
  ...settings,
  name: "deposit-workflow",
  flow: [
    onStart(DepositStart)
      .toAction(DepositAction)
      .toFinish(DepositFinish),
  ],
})
class DepositWorkflow {}

/** A child whose failing join holds its undo: its own side path ends it cleanly. */
@startOf("child-part")
class ChildPartStart {}
@finishOf("child-part")
class ChildPartFinish {}
@Workflow({
  ...settings,
  name: "child-part-workflow",
  flow: [
    onStart(ChildPartStart)
      .inParallel([toAction(BookAction), toAction(RefusingAction)])
      .join()
      .onError(StepError, toFinish(ChildPartFinish))
      .toAction(NextAction)
      .toFinish(ChildPartFinish),
  ],
})
class ChildPartWorkflow {}

/** A parent with its own deposit before a child whose partial undo is held: truly outside the part. */
@startOf("parent-part")
export class ParentPartStart {}
@finishOf("parent-part")
class ParentPartFinish {}
@Workflow({
  ...settings,
  name: "parent-part-workflow",
  flow: [
    onStart(ParentPartStart)
      .toAction(DepositAction)
      .toWorkflow(ChildPartWorkflow)
      .toAction(NextAction)
      .toFinish(ParentPartFinish),
  ],
})
class ParentPartWorkflow {}

/** A finished deposit, then a part of the tree that fails and whose undo is held: the join's, not the tree's. */
@startOf("part")
export class PartStart {}
@finishOf("part")
class PartFinish {}
@Workflow({
  ...settings,
  name: "part-workflow",
  flow: [
    onStart(PartStart)
      .toWorkflow(DepositWorkflow)
      .inParallel([toAction(BookAction), toAction(RefusingAction)])
      .join()
      .onError(StepError, toFinish(PartFinish))
      .toAction(NextAction)
      .toFinish(PartFinish),
  ],
})
class PartWorkflow {}

/** What a test does while the transfer runs, deaf to its signal. */
export const transfer: { during: (() => Promise<unknown>) | undefined } = { during: undefined };

@Action({
  ...base,
  name: "transfer-action",
  description: "Transfers money, deaf to its signal",
  compensateWith: ReturnDepositAction,
})
class TransferAction {
  async execute(): Promise<void> {
    await transfer.during?.();
    ran.push("transferred");
  }
}

/** A branch fails, the undo of the booking beside it is held, and a third branch returns only after that. */
@startOf("late")
export class LateStart {}
@finishOf("late")
class LateFinish {}
@Workflow({
  ...settings,
  name: "late-workflow",
  flow: [
    onStart(LateStart)
      .inParallel([toAction(BookAction), toAction(RefusingAction), toAction(TransferAction)])
      .join()
      .toFinish(LateFinish),
  ],
})
class LateWorkflow {}

@startOf("child")
class ChildStart {}
@finishOf("child")
class ChildFinish {}
@Workflow({
  ...settings,
  name: "child-workflow",
  flow: [
    onStart(ChildStart)
      .toAction(PrimaryPay)
      .toFinish(ChildFinish),
  ],
})
class ChildWorkflow {}

@startOf("parent")
export class ParentStart {}
@finishOf("parent")
class ParentFinish {}
@Workflow({
  ...settings,
  name: "parent-workflow",
  flow: [
    onStart(ParentStart)
      .toWorkflow(ChildWorkflow)
      .onError(
        Error,
        toAction(BackupPay)
          .toFinish(ParentFinish),
      )
      .toFinish(ParentFinish),
  ],
})
class ParentWorkflow {}

@startOf("branch")
export class BranchStart {}
@finishOf("branch")
class BranchFinish {}
@Workflow({
  ...settings,
  name: "branch-workflow",
  flow: [
    onStart(BranchStart)
      .inParallel([toAction(PrimaryPay), toAction(BookAction)])
      .join()
      .onError(Error, toFinish(BranchFinish))
      .toAction(NextAction)
      .toFinish(BranchFinish),
  ],
})
class BranchWorkflow {}

@startOf("skipped")
export class SkippedStart {}
@finishOf("skipped")
class SkippedFinish {}
@Workflow({
  ...settings,
  name: "skipped-workflow",
  flow: [
    onStart(SkippedStart)
      .inParallel([
        toAction(PrimaryPay)
          .onError(Error, skip()),
        toAction(NextAction),
      ])
      .join()
      .toAction(BackupPay)
      .toFinish(SkippedFinish),
  ],
})
class SkippedWorkflow {}

@Application({
  name: "unsealed-call-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "UNSEALED_CALL_PII_SECRET" } }),
  workflows: [
    SeedWorkflow,
    SideWorkflow,
    fallback.workflow,
    rethrow.workflow,
    silent.workflow,
    AgentWorkflow,
    UndoWorkflow,
    DepositWorkflow,
    ChildPartWorkflow,
    ParentPartWorkflow,
    PartWorkflow,
    LateWorkflow,
    ParentWorkflow,
    BranchWorkflow,
    SkippedWorkflow,
  ],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class UnsealedCallApplication {}
