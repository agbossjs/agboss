/**
 * Trees an operator pauses while a child workflow runs: a payment (undoable) in a child of a child, the same child in a
 * parallel branch, a parallel launch without any child, and a child whose failure its parent handles. Every step says that
 * it ran, and does what the test asks while it runs.
 */
import { Text } from "../../../src/dto/index.js";
import type { Class } from "../../../src/components/injection.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  Action,
  Application,
  ChildPlacement,
  ExecutionContext,
  listOf,
  Observer,
  SpendRecorder,
  type Tracked,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ExecutionErrorEvent,
  type ExecutionEndEvent,
} from "../../../src/index.js";
import { days, hours, ms, seconds, usd } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toWorkflow } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

export class NoteDto {
  @Text({ prompt: "a note" })
  note!: string;
}

/** What ran, in order, what the observers were told, and what a step does while it runs. */
export const tree = {
  ran: [] as string[],
  errors: [] as string[],
  ends: [] as string[],
  during: new Map<string, (signal: AbortSignal) => Promise<unknown>>(),
};

export function resetTree(): void {
  tree.ran.length = 0;
  tree.errors.length = 0;
  tree.ends.length = 0;
  tree.during.clear();
}

/** What every step does: it says that it ran, then does what the test asks while it runs. */
async function work(name: string, execution: ExecutionContext): Promise<void> {
  tree.ran.push(name);
  await tree.during.get(name)?.(execution.signal);
}

const doing = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: it only says that it ran",
} as const;

/** An action that says it ran under `name`. */
function stepOf(name: string, timeout = doing.timeout): Class {
  @Action({
    ...doing,
    timeout,
    name: `${name}-action`,
    description: name,
    input: { note: NoteDto },
    deps: [ExecutionContext],
  })
  class Step {
    constructor(private readonly execution: ExecutionContext) {}
    execute(): Promise<void> {
      return work(name, this.execution);
    }
  }
  return Step;
}

@Action({
  timeout: seconds(30),
  effect: "idempotent",
  name: "refund-action",
  description: "Undoes the payment",
  input: { note: NoteDto },
})
class RefundAction {
  execute(): Promise<void> {
    tree.ran.push("refund");
    return Promise.resolve();
  }
}

/** The payment: undoable, and it costs a dollar each time it runs. */
@Action({
  ...doing,
  name: "pay-action",
  description: "Pays",
  input: { note: NoteDto },
  deps: [ExecutionContext, SpendRecorder],
  compensateWith: RefundAction,
})
class PayAction {
  constructor(
    private readonly execution: ExecutionContext,
    private readonly spend: SpendRecorder,
  ) {}
  execute(): Promise<void> {
    this.spend.record({ service: "bank", cost: usd(1) });
    return work("pay", this.execution);
  }
}

/** One item of the queue: it says it ran under the item's note. */
@Action({
  ...doing,
  name: "item-action",
  description: "One item",
  input: { note: NoteDto },
  deps: [ExecutionContext],
})
class ItemAction {
  constructor(private readonly execution: ExecutionContext) {}
  execute(input: { readonly note: Tracked<NoteDto> }): Promise<void> {
    return work(input.note.note, this.execution);
  }
}

const startOf = (name: string): Class => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: name, input: NoteDto })
  class Start {}
  return Start;
};
const finishOf = (name: string): Class => {
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: name, output: NoteDto })
  class Finish {}
  return Finish;
};
const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

const FirstAction = stepOf("first");
const LastAction = stepOf("last");
const leafFlow = (name: string) => [
  onStart(startOf(name))
    .toAction(FirstAction)
    .toAction(PayAction)
    .toAction(LastAction)
    .toFinish(finishOf(name)),
];

@Workflow({ ...settings, name: "leaf-workflow", flow: leafFlow("leaf") })
class LeafWorkflow {}

/** The same child, run by whichever instance claims it. */
@Workflow({
  ...settings,
  name: "far-leaf-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: leafFlow("far-leaf"),
})
class FarLeafWorkflow {}

export const MiddleStart = startOf("middle");
@Workflow({
  ...settings,
  name: "middle-workflow",
  flow: [
    onStart(MiddleStart)
      .toAction(stepOf("before"))
      .toWorkflow(LeafWorkflow)
      .toAction(stepOf("after"))
      .toFinish(finishOf("middle")),
  ],
})
class MiddleWorkflow {}

export const RootStart = startOf("root");
@Workflow({
  ...settings,
  name: "root-workflow",
  flow: [
    onStart(RootStart)
      .toWorkflow(MiddleWorkflow)
      .toAction(stepOf("end"))
      .toFinish(finishOf("root")),
  ],
})
class RootWorkflow {}

export const ParallelStart = startOf("parallel");
@Workflow({
  ...settings,
  name: "parallel-workflow",
  flow: [
    onStart(ParallelStart)
      .inParallel([toWorkflow(LeafWorkflow), toAction(stepOf("sibling"))])
      .join()
      .toAction(stepOf("joined"))
      .toFinish(finishOf("parallel")),
  ],
})
class ParallelWorkflow {}

export const NestedStart = startOf("nested");
/** The launch with a child in it, itself in a child. */
@Workflow({
  ...settings,
  name: "nested-workflow",
  flow: [
    onStart(NestedStart)
      .toWorkflow(ParallelWorkflow)
      .toAction(stepOf("outer"))
      .toFinish(finishOf("nested")),
  ],
})
class NestedWorkflow {}

/** A child whose step has little time. */
@Workflow({
  ...settings,
  name: "brief-workflow",
  flow: [
    onStart(startOf("brief"))
      .toAction(PayAction)
      .toAction(stepOf("brief", ms(50)))
      .toFinish(finishOf("brief")),
  ],
})
class BriefWorkflow {}
export const TimedStart = startOf("timed");
const TimedFinish = finishOf("timed");
@Workflow({
  ...settings,
  name: "timed-workflow",
  flow: [
    onStart(TimedStart)
      .toWorkflow(BriefWorkflow)
      .toFinish(TimedFinish),
  ],
})
class TimedWorkflow {}

/** No child, one item at a time: a pause during the first meets the second before it starts. */
@WorkflowStart({
  name: "queue-workflow-start",
  description: "The items",
  input: listOf(NoteDto),
})
export class QueueStart {}
@Action({
  ...doing,
  name: "both-action",
  description: "After every item",
  input: { notes: listOf(NoteDto) },
  deps: [ExecutionContext],
})
class BothAction {
  constructor(private readonly execution: ExecutionContext) {}
  execute(): Promise<void> {
    return work("both", this.execution);
  }
}
@WorkflowFinish({ name: "queue-workflow-finish", description: "done", output: listOf(NoteDto) })
class QueueFinish {}
@Workflow({
  ...settings,
  name: "queue-workflow",
  flow: [
    onStart(QueueStart)
      .forEachItem(toAction(ItemAction), { takeFirst: 4, maxConcurrency: 1 })
      .join()
      .toAction(BothAction)
      .toFinish(QueueFinish),
  ],
})
class QueueWorkflow {}

export const GuardedStart = startOf("guarded");
const GuardedFinish = finishOf("guarded");
const FallbackAction = stepOf("fallback");
@Workflow({
  ...settings,
  name: "guarded-workflow",
  flow: [
    onStart(GuardedStart)
      .toWorkflow(LeafWorkflow)
      .onError(
        StepError,
        toAction(FallbackAction)
          .toFinish(GuardedFinish),
      )
      .toFinish(GuardedFinish),
  ],
})
class GuardedWorkflow {}

export const RemoteStart = startOf("remote");
@Workflow({
  ...settings,
  name: "remote-workflow",
  flow: [
    onStart(RemoteStart)
      .toWorkflow(FarLeafWorkflow)
      .toAction(stepOf("received"))
      .toFinish(finishOf("remote")),
  ],
})
class RemoteWorkflow {}

@Observer()
class TreeLog {
  onExecutionError(event: ExecutionErrorEvent): void {
    tree.errors.push(event.workflow.name);
  }
  onExecutionEnd(event: ExecutionEndEvent): void {
    tree.ends.push(event.workflow.name);
  }
}

@Application({
  name: "paused-tree-application",
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [
    LeafWorkflow,
    MiddleWorkflow,
    RootWorkflow,
    ParallelWorkflow,
    NestedWorkflow,
    TimedWorkflow,
    QueueWorkflow,
    GuardedWorkflow,
  ],
  observers: [TreeLog],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class PausedTreeApplication {}

/** The child that any instance runs, for a test of two instances (`testWith`, in-process stores). */
@Application({
  name: "far-paused-tree-application",
  version: "1.0.0",
  workflows: [FarLeafWorkflow, RemoteWorkflow],
  observers: [TreeLog],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class FarPausedTreeApplication {}

/** The same on the test's SQLite file. */
@Application({
  name: "far-paused-tree-sqlite-application",
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [FarLeafWorkflow, RemoteWorkflow],
  observers: [TreeLog],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class FarPausedTreeSqliteApplication {}
