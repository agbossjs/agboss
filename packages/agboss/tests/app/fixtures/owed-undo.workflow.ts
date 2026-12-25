/**
 * #1843 — a payment whose undo needs what the payment returns, its answer lost, the order cancelled: the shop's own code runs
 * once more to learn what to refund. In a row, in a branch of a launch, in a child workflow, in one a worker runs, and by an action that says its
 * code must not run twice. `passes` is every run of the paying code; the levers say what it does the second time.
 */
import {
  Action,
  Application,
  ChildPlacement,
  ExecutionContext,
  Idempotency,
  Observer,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  type ActionStartEvent,
} from "../../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  MortalExecutionLeaseRepository,
  StampedExecutionRecordRepository,
} from "../../infrastructure/fixtures/recovery.workflow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { MortalSqliteExecutionLeaseRepository } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { base, Book, did, noted, orderWorkflow, sent, settings } from "./cancelled-call.workflow.js";

/** One run of the paying action's code. */
export interface Pass {
  readonly isAborted: boolean;
  readonly isForUndo: boolean;
}

export const passes: Pass[] = [];

type Lever = (idempotency: Idempotency) => Promise<unknown>;
/** What happens in the shop's code, by the place it happens at. */
export const levers: { first?: Lever; again?: Lever; refunding?: Lever; refunded?: Lever } = {};

const hangUp = (): Promise<{ id: string }> => Promise.reject(new Error("socket hang up"));

/** What the bank says when it is asked for the charge, and what becomes of the charge itself. */
export const bank = {
  /** `signal`: the call's own. */
  charge: hangUp as (signal: AbortSignal) => Promise<{ id: string }>,
  verdict: (): Reconciliation<{ id: string }> => Reconciliation.unknown("the bank cannot say"),
};

export function resetOwed(): void {
  passes.length = 0;
  observed.length = 0;
  delete levers.first;
  delete levers.again;
  delete levers.refunding;
  delete levers.refunded;
  bank.verdict = () => Reconciliation.unknown("the bank cannot say");
  bank.charge = hangUp;
}

/** The charge is out, and nobody answers it before the call is given up. */
export const unanswered = (signal: AbortSignal): Promise<{ id: string }> =>
  new Promise((_, reject) => {
    signal.addEventListener("abort", () => {
      reject(new Error("given up"));
    });
  });

export class ChargeDto {
  @Text({ prompt: "the charge's id" })
  id!: string;
}

/** One call of the bank, made once. */
const callBank = (
  idempotency: Idempotency,
  name: string,
  send: (call: { readonly signal: AbortSignal }) => Promise<{ id: string }>,
) =>
  idempotency.sendOnce({
    ...{ name, target: "bank", request: { order: 42 } },
    ...{ timeout: seconds(5), ttl: Ttl.Forever, send },
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() => bank.verdict()),
  });

@Action({
  ...{ ...base, name: "refund-charge-action", description: "Refunds the charge" },
  input: { charge: ChargeDto },
  deps: [Idempotency],
})
class RefundCharge {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ charge }: { charge: ChargeDto }): Promise<void> {
    await levers.refunding?.(this.idempotency);
    await callBank(this.idempotency, "refund", () => {
      sent.push(`refund of ${charge.id}`);
      return Promise.resolve({ id: "re-1" });
    });
    await levers.refunded?.(this.idempotency);
  }
}

/** The paying code: the charge's answer is lost the first time. */
async function charged(idempotency: Idempotency, context: ExecutionContext): Promise<ChargeDto> {
  passes.push({
    isAborted: context.signal.aborted,
    isForUndo: context.step.isForUndo === true,
  });
  await levers.first?.(idempotency);
  if (passes.length > 1) await levers.again?.(idempotency);
  const { result } = await callBank(idempotency, "charge", ({ signal }) => {
    sent.push("charge");
    return bank.charge(signal);
  });
  return Object.assign(new ChargeDto(), { id: result.id });
}

const paying = {
  deps: [Idempotency, ExecutionContext],
  output: ChargeDto,
  compensateWith: RefundCharge,
} as const;

@Action({ ...{ ...base, name: "charge-action", description: "Pays" }, ...paying })
export class Charge {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute(): Promise<ChargeDto> {
    return charged(this.idempotency, this.context);
  }
}

@Action({ ...{ ...noted, name: "charge-once-action", description: "Pays" }, ...paying })
class ChargeOnce {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  execute(): Promise<ChargeDto> {
    return charged(this.idempotency, this.context);
  }
}

@Action({ ...noted, name: "beside-action", description: "Runs beside the payment", output: ChargeDto })
class Beside {
  execute(): Promise<ChargeDto> {
    did.push("beside");
    return Promise.resolve(Object.assign(new ChargeDto(), { id: "none" }));
  }
}

@Action({
  ...{ ...noted, name: "receipt-action", description: "What follows the payment" },
  input: { charge: ChargeDto },
})
class Receipt {
  execute(): Promise<void> {
    did.push("next");
    return Promise.resolve();
  }
}

@Action({
  ...{ ...noted, name: "receipts-action", description: "What follows the launch" },
  input: { charges: listOf(ChargeDto) },
})
class Receipts {
  execute(): Promise<void> {
    did.push("next");
    return Promise.resolve();
  }
}

/** Booked, then paid. */
export const inRow = orderWorkflow("owed", Book, Charge, Receipt);
/** Booked, then paid by code that must not run twice. */
export const once = orderWorkflow("once", Book, ChargeOnce, Receipt);

@WorkflowStart({ name: "beside-workflow-start", description: "b", input: WorkflowStartTextDto })
export class BesideStart {}
@WorkflowFinish({ name: "beside-workflow-finish", description: "b", output: WorkflowStartTextDto })
class BesideFinish {}
@Workflow({
  ...settings,
  name: "beside-workflow",
  flow: [
    onStart(BesideStart)
      .inParallel([toAction(Beside), toAction(Charge)])
      .join()
      .toAction(Receipts)
      .toFinish(BesideFinish),
  ],
})
class BesideWorkflow {}

@WorkflowStart({ name: "above-workflow-start", description: "a", input: WorkflowStartTextDto })
export class AboveStart {}
@WorkflowFinish({ name: "above-workflow-finish", description: "a", output: WorkflowStartTextDto })
class AboveFinish {}
@Workflow({
  ...settings,
  name: "above-workflow",
  flow: [onStart(AboveStart)
    .toWorkflow(inRow.workflow)
    .toFinish(AboveFinish)],
})
class AboveWorkflow {}

@WorkflowStart({ name: "far-child-workflow-start", description: "f", input: WorkflowStartTextDto })
class FarChildStart {}
@WorkflowFinish({
  ...{ name: "far-child-workflow-finish", description: "f" },
  output: WorkflowStartTextDto,
})
class FarChildFinish {}
@Workflow({
  ...settings,
  name: "far-child-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(FarChildStart)
      .toAction(Book)
      .toAction(Charge)
      .toAction(Receipt)
      .toFinish(FarChildFinish),
  ],
})
class FarChildWorkflow {}

@WorkflowStart({ name: "far-workflow-start", description: "f", input: WorkflowStartTextDto })
export class FarStart {}
@WorkflowFinish({ name: "far-workflow-finish", description: "f", output: WorkflowStartTextDto })
class FarFinish {}
@Workflow({
  ...settings,
  name: "far-workflow",
  flow: [onStart(FarStart)
    .toWorkflow(FarChildWorkflow)
    .toFinish(FarFinish)],
})
class FarWorkflow {}

/** Every start of the paying action its observers were told of: whether it was for the undo. */
export const observed: boolean[] = [];

@Observer()
class ChargeLog {
  onActionStart(event: ActionStartEvent): void {
    if (event.name === "charge-action") observed.push(event.step.isForUndo === true);
  }
}

const application = {
  observers: [ChargeLog],
  version: "1.0.0",
  workflows: [inRow.workflow, once.workflow, BesideWorkflow, AboveWorkflow, FarWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
} as const;

@Application({
  ...application,
  name: "owed-undo-application",
  providers: [RecordingLogger, MortalExecutionLeaseRepository, StampedExecutionRecordRepository],
})
export class OwedUndoApplication {}

/** The same on one SQLite file. */
@Application({
  ...application,
  name: "sqlite-owed-undo-application",
  providers: [RecordingLogger],
  storage: sqliteTestStorage({ replace: [MortalSqliteExecutionLeaseRepository] }),
})
export class SqliteOwedUndoApplication {}
