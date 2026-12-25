/** Trees that paid and still run a step when `app.stop` comes: that step then fails, and what was paid stays. */
import type { Class } from "../../../src/components/injection.js";
import { Text } from "../../../src/dto/index.js";
import {
  Action,
  Application,
  ChildPlacement,
  StepError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

export class NoteDto {
  @Text({ prompt: "a note" }) note!: string;
}

/** What ran, in order, the gate the step in flight waits at before it fails, and what the bank does with a refund. */
export const kept = {
  ran: [] as string[],
  fail: (): void => undefined,
  gate: Promise.resolve(),
  bank: (): Promise<void> => Promise.resolve(),
};

export function resetKept(): void {
  kept.ran.length = 0;
  kept.bank = () => Promise.resolve();
  kept.gate = new Promise((resolve) => {
    kept.fail = resolve;
  });
}

const told = {
  effect: "at-least-once",
  reason: "a test double",
  timeout: seconds(600),
  input: { note: NoteDto },
} as const;

@Action({
  timeout: seconds(600),
  input: { note: NoteDto },
  effect: "idempotent",
  name: "refund-action",
  description: "gives the payment back",
})
class RefundAction {
  async execute(): Promise<void> {
    kept.ran.push("refund");
    await kept.bank();
  }
}

@Action({ ...told, name: "pay-action", description: "pays", compensateWith: RefundAction })
class PayAction {
  execute(): void {
    kept.ran.push("pay");
  }
}

@Action({ ...told, name: "failing-action", description: "fails once the gate opens" })
class FailingAction {
  async execute(): Promise<void> {
    kept.ran.push("failing");
    await kept.gate;
    throw new Error("the step failed");
  }
}

@Action({ ...told, name: "after-action", description: "comes after the join" })
class AfterAction {
  execute(): void {
    kept.ran.push("after");
  }
}

const startOf = (name: string): Class => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: "starts", input: NoteDto })
  class Start {}
  return Start;
};
const finishOf = (name: string): Class => {
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: "ends", output: NoteDto })
  class Finish {}
  return Finish;
};
const common = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@Workflow({
  ...common,
  name: "paying-workflow",
  flow: [
    onStart(startOf("paying"))
      .toAction(PayAction)
      .toFinish(finishOf("paying")),
  ],
})
class PayingWorkflow {}

@Workflow({
  ...common,
  name: "queue-paying-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(startOf("queue-paying"))
      .toAction(PayAction)
      .toFinish(finishOf("queue-paying")),
  ],
})
class QueuePayingWorkflow {}

const PlainStart = startOf("plain");
@Workflow({
  ...common,
  name: "plain-workflow",
  flow: [
    onStart(PlainStart)
      .toAction(PayAction)
      .toAction(FailingAction)
      .toFinish(finishOf("plain")),
  ],
})
class PlainWorkflow {}

const StepStart = startOf("step");
@Workflow({
  ...common,
  name: "step-workflow",
  flow: [
    onStart(StepStart)
      .toWorkflow(PayingWorkflow)
      .toAction(FailingAction)
      .onError(StepError, toFinish(finishOf("step-failed")))
      .toFinish(finishOf("step")),
  ],
})
class StepWorkflow {}

const QueuedStart = startOf("queued");
@Workflow({
  ...common,
  name: "queued-workflow",
  flow: [
    onStart(QueuedStart)
      .toWorkflow(QueuePayingWorkflow)
      .toAction(FailingAction)
      .toFinish(finishOf("queued")),
  ],
})
class QueuedWorkflow {}

const JoinStart = startOf("join");
@Workflow({
  ...common,
  name: "join-workflow",
  flow: [
    onStart(JoinStart)
      .inParallel([toAction(PayAction), toAction(FailingAction)])
      .join()
      .onError(StepError, toFinish(finishOf("join-failed")))
      .toAction(AfterAction)
      .toFinish(finishOf("join")),
  ],
})
class JoinWorkflow {}

const BareJoinStart = startOf("bare-join");
@Workflow({
  ...common,
  name: "bare-join-workflow",
  flow: [
    onStart(BareJoinStart)
      .inParallel([toAction(PayAction), toAction(FailingAction)])
      .join()
      .toAction(AfterAction)
      .toFinish(finishOf("bare-join")),
  ],
})
class BareJoinWorkflow {}

const ChildJoinStart = startOf("child-join");
@Workflow({
  ...common,
  name: "child-join-workflow",
  flow: [
    onStart(ChildJoinStart)
      .inParallel([toWorkflow(PayingWorkflow), toAction(FailingAction)])
      .join()
      .onError(StepError, toFinish(finishOf("child-join-failed")))
      .toAction(AfterAction)
      .toFinish(finishOf("child-join")),
  ],
})
class ChildJoinWorkflow {}

/** Every shape of a tree that paid while another step of it still runs. */
export const SHAPES = [
  ["a step after a paid step, no side path", PlainStart],
  ["a step after a paid child, with a side path", StepStart],
  ["a step after a paid child of the queue, no side path", QueuedStart],
  ["a branch beside a paid step, with a side path", JoinStart],
  ["a branch beside a paid step, no side path", BareJoinStart],
  ["a branch beside a paid child, with a side path", ChildJoinStart],
] as const;

/** The ones whose failed step undoes a part of the tree before the tree ends. */
export const PART_SHAPES = SHAPES.filter(([, start]) =>
  [StepStart, JoinStart, BareJoinStart, ChildJoinStart].includes(start),
);

const application = {
  version: "1.0.0",
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
  workflows: [
    PayingWorkflow,
    QueuePayingWorkflow,
    PlainWorkflow,
    StepWorkflow,
    QueuedWorkflow,
    JoinWorkflow,
    BareJoinWorkflow,
    ChildJoinWorkflow,
  ],
} as const;

@Application({ ...application, name: "stop-keeps-application" })
export class StopKeepsApplication {}

@Application({
  ...application,
  name: "stop-keeps-sqlite-application",
  storage: sqliteTestStorage({}),
})
export class SqliteStopKeepsApplication {}
