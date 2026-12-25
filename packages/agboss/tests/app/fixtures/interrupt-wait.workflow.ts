import { Text } from "../../../src/dto/index.js";
import {
  Action,
  Agent,
  inline,
  listOf,
  Tool,
  ChildPlacement,
  ExecutionContext,
  Observer,
  type InterruptCleanupErrorEvent,
  type Tracked,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { secret, SqliteDriver } from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import {
  ReserveSeatAction,
  SeatDto,
  UndoDesk,
  UndoRequestDto,
} from "../../flow/runtime/fixtures/undo.workflow.js";

/**
 * #1341b: a step with a slow `onInterrupted` cleanup, after a reservation that an undo releases —
 * what the run, its lease and the undo do while the cleanup still runs.
 */
export const waitSeen = {
  log: [] as string[],
  /** The instance the slow step ran on. */
  ranOn: "",
  errors: [] as string[],
  /** Fails the branch beside the workflow that reserves. */
  fail: (): void => undefined,
  failing: Promise.resolve(),
  /** How the step answers its abort; by default it returns. */
  answer: undefined as ((signal: AbortSignal) => Promise<unknown>) | undefined,
  /** Lets the held cleanup end. */
  let: (): void => undefined,
  held: Promise.resolve(),
};

export function resetWait(): void {
  waitSeen.log.length = 0;
  waitSeen.errors.length = 0;
  waitSeen.answer = undefined;
  waitSeen.failing = new Promise((resolve) => {
    waitSeen.fail = resolve;
  });
  waitSeen.held = new Promise((resolve) => {
    waitSeen.let = resolve;
  });
}

export class SlowDto {
  @Text({ prompt: "what was done" })
  text!: string;
}

/** Waits for its abort; its cleanup waits until the test lets it end. */
async function slow(executionContext: ExecutionContext): Promise<SlowDto> {
  const { signal } = executionContext;
  executionContext.onInterrupted(async (reason) => {
    waitSeen.log.push(`cleanup:begun:${reason}`);
    await waitSeen.held;
    waitSeen.log.push("cleanup:done");
  });
  waitSeen.log.push("step:begun");
  waitSeen.ranOn = executionContext.tenant.application.instanceId;
  await waitSeen.answer?.(signal);
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener("abort", () => {
      resolve();
    });
  });
  waitSeen.log.push("step:returned");
  return { text: "interrupted" };
}

@Action({
  timeout: hours(1),
  name: "slow-action",
  description: "Waits for its abort",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { seat: SeatDto },
  output: SlowDto,
  deps: [ExecutionContext],
})
export class SlowAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(_input: { readonly seat: Tracked<SeatDto> }): Promise<SlowDto> {
    return slow(this.executionContext);
  }
}

@Action({
  timeout: seconds(2),
  name: "slow-timed-action",
  description: "Waits past its timeout",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { seat: SeatDto },
  output: SlowDto,
  deps: [ExecutionContext],
})
export class SlowTimedAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(_input: { readonly seat: Tracked<SeatDto> }): Promise<SlowDto> {
    return slow(this.executionContext);
  }
}

@WorkflowStart({ name: "wait-workflow-start", description: "Reserve, wait", input: UndoRequestDto })
export class WaitStart {}

@WorkflowFinish({ name: "wait-workflow-finish", description: "The note", output: SlowDto })
export class WaitFinish {}

@Workflow({
  name: "wait-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  providers: [UndoDesk],
  flow: [onStart(WaitStart)
    .toAction(ReserveSeatAction)
    .toAction(SlowAction)
    .toFinish(WaitFinish)],
})
export class WaitWorkflow {}

@WorkflowStart({ name: "timed-workflow-start", description: "Times out", input: UndoRequestDto })
export class TimedStart {}

@WorkflowFinish({ name: "timed-workflow-finish", description: "The note", output: SlowDto })
export class TimedFinish {}

@Workflow({
  name: "timed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  providers: [UndoDesk],
  flow: [
    onStart(TimedStart)
      .toAction(ReserveSeatAction)
      .toAction(SlowTimedAction)
      .toFinish(TimedFinish),
  ],
})
export class TimedWorkflow {}

@WorkflowStart({ name: "queued-child-workflow-start", description: "A child", input: SeatDto })
export class QueuedChildStart {}

@WorkflowFinish({ name: "queued-child-workflow-finish", description: "The note", output: SlowDto })
export class QueuedChildFinish {}

@Workflow({
  name: "queued-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  placement: ChildPlacement.AnyWorker,
  flow: [onStart(QueuedChildStart)
    .toAction(SlowAction)
    .toFinish(QueuedChildFinish)],
})
export class QueuedChildWorkflow {}

@WorkflowStart({
  name: "queued-parent-workflow-start",
  description: "A parent",
  input: UndoRequestDto,
})
export class QueuedParentStart {}

@WorkflowFinish({ name: "queued-parent-workflow-finish", description: "The note", output: SlowDto })
export class QueuedParentFinish {}

@Workflow({
  name: "queued-parent-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  providers: [UndoDesk],
  flow: [
    onStart(QueuedParentStart)
      .toAction(ReserveSeatAction)
      .toWorkflow(QueuedChildWorkflow)
      .toFinish(QueuedParentFinish),
  ],
})
export class QueuedParentWorkflow {}

@Action({
  timeout: hours(1),
  name: "failing-beside-action",
  description: "Fails when the test says so",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { request: UndoRequestDto },
  output: SlowDto,
})
export class FailingBesideAction {
  async execute(_input: { readonly request: Tracked<UndoRequestDto> }): Promise<SlowDto> {
    await waitSeen.failing;
    throw new Error("the branch beside failed");
  }
}

@Action({
  timeout: hours(1),
  name: "after-beside-action",
  description: "Runs only when the join succeeded",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { notes: listOf(SlowDto) },
  output: SlowDto,
})
export class AfterBesideAction {
  execute(_input: { readonly notes: readonly Tracked<SlowDto>[] }): Promise<SlowDto> {
    return Promise.resolve({ text: "joined" });
  }
}

@WorkflowStart({ name: "beside-workflow-start", description: "A join", input: UndoRequestDto })
export class BesideStart {}

@WorkflowFinish({ name: "beside-workflow-finish", description: "The note", output: SlowDto })
export class BesideFinish {}

@WorkflowFinish({
  name: "beside-failed-workflow-finish",
  description: "After the join failed",
  output: UndoRequestDto,
})
export class BesideFailed {}

/** A join that fails while the child of its other branch, a child of this process, has a queued child. */
@Workflow({
  name: "beside-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(BesideStart)
      .inParallel([toWorkflow(QueuedParentWorkflow), toAction(FailingBesideAction)])
      .join()
      .onError(StepError, toFinish(BesideFailed))
      .toAction(AfterBesideAction)
      .toFinish(BesideFinish),
  ],
})
export class BesideWorkflow {}

@Tool({
  name: "slow-tool",
  description: "Waits past its timeout",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: SlowDto,
  output: SlowDto,
  timeout: seconds(2),
  deps: [ExecutionContext],
})
export class SlowTool {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(_input: SlowDto): Promise<SlowDto> {
    return slow(this.executionContext);
  }
}

@Agent({
  name: "slow-agent",
  description: "Calls the slow tool",
  prompt: inline("Call the tool."),
  tools: [SlowTool],
  model: "test/slow",
  input: { seat: SeatDto },
  output: SlowDto,
})
export class SlowAgent {}

@WorkflowStart({ name: "tool-workflow-start", description: "A tool", input: UndoRequestDto })
export class ToolStart {}

@WorkflowFinish({ name: "tool-workflow-finish", description: "The note", output: SlowDto })
export class ToolFinish {}

@Workflow({
  name: "tool-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 3 } },
  providers: [UndoDesk],
  flow: [onStart(ToolStart)
    .toAction(ReserveSeatAction)
    .toAgent(SlowAgent)
    .toFinish(ToolFinish)],
})
export class ToolWorkflow {}

@Observer({ name: "wait-observer" })
export class WaitObserver {
  onInterruptCleanupError(event: InterruptCleanupErrorEvent): void {
    waitSeen.errors.push(
      `${event.reason}:${event.error instanceof Error ? event.error.message : ""}`,
    );
  }
}

@Application({
  name: "wait-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [WaitWorkflow, TimedWorkflow, QueuedParentWorkflow, ToolWorkflow, BesideWorkflow],
  observers: [WaitObserver],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(5) },
  retention: { executionRecords: hours(24) },
})
export class WaitApplication {}

/**
 * `WaitApplication` on SQLite stores of its own file — a test of it says `storage: "listed"`. One per
 * test: a file two tests share gives the second one ids the first one used.
 */
export function waitSqliteApplication(): typeof WaitApplication {
  @DatabaseStorage({
    driver: SqliteDriver.inMemory(),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
    idempotencySecret: secret("AGBOSS_IDEMPOTENCY_SECRET"),
  })
  class WaitStorage {}

  @Application({
    name: "wait-sqlite-application",
    version: "1.0.0",
    workflows: [WaitWorkflow, TimedWorkflow, QueuedParentWorkflow, BesideWorkflow],
    observers: [WaitObserver],
    budgets: TEST_BUDGETS,
    executionLimits: { shutdownTimeout: seconds(5) },
    retention: { executionRecords: hours(24) },
    storage: WaitStorage,
  })
  class WaitSqliteApplication {}
  return WaitSqliteApplication;
}

/** `WaitApplication` whose cleanups outlast every lease of a test. */
@Application({
  name: "wait-long-application",
  version: "1.0.0",
  workflows: [WaitWorkflow],
  observers: [WaitObserver],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(600) },
  retention: { executionRecords: hours(24) },
})
export class WaitLongApplication {}
