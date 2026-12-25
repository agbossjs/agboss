import {
  Action,
  ExecutionContext,
  listOf,
  Observer,
  type InterruptCleanupErrorEvent,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Text } from "../../../src/dto/index.js";
import { Application } from "../../../src/application/application.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toFinish } from "../../helpers/flow.js";

/**
 * #1341b: `onInterrupted` cleanups of the steps beside a plain one — of an undo action, and of the
 * branches of a join.
 */
export const undoSeen = {
  log: [] as string[],
  errors: [] as string[],
  /** Whether the undo's cleanup throws; else it never returns. */
  isThrowing: false,
};

export class HeldDto {
  @Text({ prompt: "what is held" })
  id!: string;
}

/** Registers a cleanup and waits for the abort of its step. */
async function deaf(executionContext: ExecutionContext, name: string): Promise<void> {
  executionContext.onInterrupted((reason) => {
    undoSeen.log.push(`${name}:cleanup:${reason}`);
    if (undoSeen.isThrowing) throw new Error(`${name} cleanup failed`);
    return new Promise(() => undefined);
  });
  undoSeen.log.push(`${name}:begun`);
  await new Promise<void>((resolve) => {
    executionContext.signal.addEventListener("abort", () => {
      resolve();
    });
  });
}

@Action({
  timeout: seconds(2),
  name: "deaf-release-action",
  description: "An undo that never answers in time",
  effect: "idempotent",
  input: { held: HeldDto },
  deps: [ExecutionContext],
})
export class DeafReleaseAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(_input: { readonly held: Tracked<HeldDto> }): Promise<void> {
    await deaf(this.executionContext, "undo");
  }
}

@Action({
  timeout: hours(1),
  name: "hold-thing-action",
  description: "Holds a thing",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { request: HeldDto },
  output: HeldDto,
  compensateWith: DeafReleaseAction,
})
export class HoldThingAction {
  execute(input: { readonly request: Tracked<HeldDto> }): Promise<HeldDto> {
    return Promise.resolve({ id: input.request.id });
  }
}

@Action({
  timeout: hours(1),
  name: "waits-action",
  description: "Waits for its abort",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { held: HeldDto },
  output: HeldDto,
  deps: [ExecutionContext],
})
export class WaitsAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(input: { readonly held: Tracked<HeldDto> }): Promise<HeldDto> {
    await deaf(this.executionContext, "step");
    return { id: input.held.id };
  }
}

@WorkflowStart({ name: "held-thing-workflow-start", description: "Hold, wait", input: HeldDto })
export class HeldThingStart {}

@WorkflowFinish({ name: "held-thing-workflow-finish", description: "Done", output: HeldDto })
export class HeldThingFinish {}

@Workflow({
  name: "held-thing-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(HeldThingStart)
      .toAction(HoldThingAction)
      .toAction(WaitsAction)
      .toFinish(HeldThingFinish),
  ],
})
export class HeldThingWorkflow {}

@Action({
  timeout: hours(1),
  name: "branch-waits-action",
  description: "Waits for its abort, in a branch",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { request: HeldDto },
  output: HeldDto,
  deps: [ExecutionContext],
})
export class BranchWaitsAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(input: { readonly request: Tracked<HeldDto> }): Promise<HeldDto> {
    await deaf(this.executionContext, "branch");
    return { id: input.request.id };
  }
}

@Action({
  timeout: hours(1),
  name: "branch-quick-action",
  description: "Answers at once, in a branch",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { request: HeldDto },
  output: HeldDto,
})
export class BranchQuickAction {
  execute(input: { readonly request: Tracked<HeldDto> }): Promise<HeldDto> {
    return Promise.resolve({ id: input.request.id });
  }
}

@Action({
  timeout: hours(1),
  name: "after-branches-action",
  description: "Runs after the join",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { things: listOf(HeldDto) },
  output: HeldDto,
})
export class AfterBranchesAction {
  execute(_input: { readonly things: readonly Tracked<HeldDto>[] }): Promise<HeldDto> {
    return Promise.resolve({ id: "joined" });
  }
}

@WorkflowStart({ name: "branch-wait-workflow-start", description: "Two branches", input: HeldDto })
export class BranchWaitStart {}

@WorkflowFinish({ name: "branch-wait-workflow-finish", description: "Done", output: HeldDto })
export class BranchWaitFinish {}

@Workflow({
  name: "branch-wait-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(BranchWaitStart)
      .inParallel([toAction(BranchWaitsAction), toAction(BranchQuickAction)])
      .join()
      .toAction(AfterBranchesAction)
      .toFinish(BranchWaitFinish),
  ],
})
export class BranchWaitWorkflow {}

@Observer({ name: "undo-cleanup-observer" })
export class UndoCleanupObserver {
  onInterruptCleanupError(event: InterruptCleanupErrorEvent): void {
    undoSeen.errors.push(
      `${event.reason}:${event.error instanceof Error ? event.error.message : ""}`,
    );
  }
}

@Application({
  name: "undo-cleanup-application",
  version: "1.0.0",
  workflows: [HeldThingWorkflow, BranchWaitWorkflow],
  observers: [UndoCleanupObserver],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(5) },
})
export class UndoCleanupApplication {}
