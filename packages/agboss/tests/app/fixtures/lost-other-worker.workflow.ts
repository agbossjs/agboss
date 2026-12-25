/**
 * #1897: an `OtherWorker` child whose worker is lost after it finished a paid step and before the child ended. Its parent either
 * handles the failure or fails with it. The child of another parent is lost while it pays (`remote-effects.workflow.ts`). A child may wait 5 s for its claim, or 70 s: longer than another instance needs to take the
 * parent over.
 */
import {
  Action,
  Application,
  ChildPlacement,
  ExecutionContext,
  StepError,
  type Tracked,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { SeatDto } from "../../flow/runtime/fixtures/undo.workflow.js";
import { onStart, toFinish } from "../../helpers/flow.js";
import { PayAction, ReportPaymentAction } from "./remote-effects.workflow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** What ran, in order, whether the long step ends by itself, and how the undo of the booking goes. */
export const lost = {
  ran: [] as string[],
  isLong: true,
  /** The long step hears no abort: it ends when the test says so, though its worker is shut out. */
  isDeaf: false,
  /** Ends a long step that is under way, whatever became of its instance. */
  finishLong: (): void => undefined,
  /** The undo's key at every start of it: one undo has one key, however often it is begun. */
  undoKeys: [] as string[],
  isUndoStuck: false,
  /** The undos that are stuck end: their process is long gone, so they do nothing more. */
  stuckEnds: [] as (() => void)[],
  isUndoRefused: false,
};

export function resetLost(): void {
  lost.ran.length = 0;
  lost.isLong = true;
  lost.isDeaf = false;
  lost.finishLong = () => undefined;
  lost.undoKeys.length = 0;
  lost.isUndoStuck = false;
  lost.stuckEnds.length = 0;
  lost.isUndoRefused = false;
}

const doing = {
  timeout: seconds(600),
  effect: "at-least-once",
  reason: "a test double: it only says that it ran",
} as const;

@Action({
  timeout: seconds(30),
  name: "unbook-action",
  description: "Gives the seat back",
  effect: "idempotent",
  input: { seat: SeatDto },
  deps: [ExecutionContext],
})
class UnbookAction {
  constructor(private readonly execution: ExecutionContext) {}
  async execute(_input: { readonly seat: Tracked<SeatDto> }): Promise<void> {
    lost.undoKeys.push(this.execution.step.idempotencyKey);
    if (lost.isUndoStuck)
      await new Promise((_resolve, reject) => {
        lost.stuckEnds.push(() => {
          reject(new Error("the process is gone"));
        });
      });
    if (lost.isUndoRefused) throw new Error("the seat is not taken back");
    lost.ran.push("unbook");
  }
}

@Action({
  ...doing,
  name: "book-action",
  description: "Pays for a seat",
  input: { item: ItemDto },
  output: SeatDto,
  compensateWith: UnbookAction,
})
class BookAction {
  execute(): Promise<SeatDto> {
    lost.ran.push("book");
    return Promise.resolve({ seatId: "seat-1" });
  }
}

@Action({
  ...doing,
  name: "long-action",
  description: "Works until its instance goes",
  input: { item: ItemDto, seat: SeatDto },
  output: ItemDto,
  deps: [ExecutionContext],
})
class LongAction {
  constructor(private readonly execution: ExecutionContext) {}
  async execute({
    item,
  }: {
    readonly item: Tracked<ItemDto>;
    readonly seat: Tracked<SeatDto>;
  }): Promise<ItemDto> {
    lost.ran.push("long");
    const { signal } = this.execution;
    if (lost.isLong)
      await new Promise<void>((resolve, reject) => {
        lost.finishLong = resolve;
        signal.addEventListener("abort", () => {
          if (!lost.isDeaf) reject(new Error("the instance goes"));
        });
      });
    lost.ran.push("done");
    return { name: item.name, delay: item.delay, outcome: item.outcome };
  }
}

/** The step after the long one: a worker shut out never comes to it. */
@Action({
  ...doing,
  name: "after-action",
  description: "Goes on with the seat",
  input: { item: ItemDto },
  output: ItemDto,
})
class AfterAction {
  execute({ item }: { readonly item: Tracked<ItemDto> }): Promise<ItemDto> {
    lost.ran.push("after");
    return Promise.resolve({ name: item.name, delay: item.delay, outcome: item.outcome });
  }
}

const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@WorkflowStart({ name: "seat-workflow-start", description: "One item", input: ItemDto })
class SeatWorkflowStart {}
@WorkflowFinish({ name: "seat-workflow-finish", description: "The item", output: ItemDto })
class SeatWorkflowFinish {}
@Workflow({
  ...settings,
  name: "seat-workflow",
  placement: ChildPlacement.OtherWorker,
  flow: [
    onStart(SeatWorkflowStart)
      .toAction(BookAction)
      .toAction(LongAction)
      .toAction(AfterAction)
      .toFinish(SeatWorkflowFinish),
  ],
})
class SeatWorkflow {}

@WorkflowStart({ name: "failing-workflow-start", description: "One item", input: ItemDto })
export class FailingStart {}
@WorkflowFinish({ name: "failing-workflow-finish", description: "The item", output: ItemDto })
class FailingFinish {}
/** The child's failure is the root's. */
@Workflow({
  ...settings,
  name: "failing-workflow",
  flow: [
    onStart(FailingStart)
      .toWorkflow(SeatWorkflow)
      .toFinish(FailingFinish),
  ],
})
class FailingWorkflow {}

@WorkflowStart({ name: "handling-workflow-start", description: "One item", input: ItemDto })
export class HandlingStart {}
@WorkflowFinish({ name: "handling-workflow-finish", description: "The item", output: ItemDto })
class HandlingFinish {}
@WorkflowFinish({ name: "handled-workflow-finish", description: "No seat", output: ItemDto })
class HandledFinish {}
/** The child's failure is handled: the root finishes. */
@Workflow({
  ...settings,
  name: "handling-workflow",
  flow: [
    onStart(HandlingStart)
      .toWorkflow(SeatWorkflow)
      .onError(StepError, toFinish(HandledFinish))
      .toFinish(HandlingFinish),
  ],
})
class HandlingWorkflow {}

@WorkflowStart({ name: "charging-workflow-start", description: "One item", input: ItemDto })
class ChargingStart {}
@WorkflowFinish({ name: "charging-workflow-finish", description: "Paid", output: ItemResultDto })
class ChargingFinish {}
/** Its first step pays, and the test says how that ends. */
@Workflow({
  ...settings,
  name: "charging-workflow",
  placement: ChildPlacement.OtherWorker,
  flow: [
    onStart(ChargingStart)
      .toAction(PayAction)
      .toAction(ReportPaymentAction)
      .toFinish(ChargingFinish),
  ],
})
class ChargingWorkflow {}

@WorkflowStart({ name: "charged-workflow-start", description: "One item", input: ItemDto })
export class ChargedStart {}
@WorkflowFinish({ name: "charged-workflow-finish", description: "Paid", output: ItemResultDto })
class ChargedFinish {}
@WorkflowFinish({ name: "uncharged-workflow-finish", description: "Not paid", output: ItemDto })
class UnchargedFinish {}
/** It handles every failure of its child. */
@Workflow({
  ...settings,
  name: "charged-workflow",
  flow: [
    onStart(ChargedStart)
      .toWorkflow(ChargingWorkflow)
      .onError(StepError, toFinish(UnchargedFinish))
      .toFinish(ChargedFinish),
  ],
})
class ChargedWorkflow {}

@WorkflowStart({ name: "telling-workflow-start", description: "One item", input: ItemDto })
export class TellingStart {}
@WorkflowFinish({ name: "telling-workflow-finish", description: "The item", output: ItemDto })
class TellingFinish {}
@WorkflowFinish({ name: "never-ran-workflow-finish", description: "No worker", output: ItemDto })
class NeverRanFinish {}
@WorkflowFinish({ name: "given-up-workflow-finish", description: "It failed", output: ItemDto })
class GivenUpFinish {}
/** It tells a child no worker ran from one that had begun, by the class of the error. */
@Workflow({
  ...settings,
  name: "telling-workflow",
  flow: [
    onStart(TellingStart)
      .toWorkflow(SeatWorkflow)
      .onError(StepError.ChildWorkerUnavailable, toFinish(NeverRanFinish))
      .onError(StepError.Child, toFinish(GivenUpFinish))
      .toFinish(TellingFinish),
  ],
})
class TellingWorkflow {}

const base = {
  name: "lost-other-worker-application",
  version: "1.0.0",
  workflows: [FailingWorkflow, HandlingWorkflow, ChargedWorkflow, TellingWorkflow] as Class[],
  budgets: TEST_BUDGETS,
};
const claimedWithin = (timeout: number) => ({
  executionLimits: { childClaimTimeout: seconds(timeout) },
});

@Application({ ...base, ...claimedWithin(5) })
export class LostWorkerApplication {}
@Application({ ...base, ...claimedWithin(5), storage: sqliteTestStorage() })
export class LostWorkerSqliteApplication {}
@Application({ ...base, ...claimedWithin(70) })
export class PatientApplication {}
@Application({ ...base, ...claimedWithin(70), storage: sqliteTestStorage() })
export class PatientSqliteApplication {}
