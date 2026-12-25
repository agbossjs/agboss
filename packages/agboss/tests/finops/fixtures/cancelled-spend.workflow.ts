/**
 * #1872: a step that paid a service and works on until its execution is cancelled — on the main path, in the two
 * branches of a launch, and in a child — and one that pays and throws a value that is no object.
 */
import { Application } from "../../../src/application/application.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  ExecutionContext,
  FencedEffectRepository,
  listOf,
  SpendRecorder,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, seconds, Ttl, usd } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toWorkflow } from "../../helpers/flow.js";

/** The steps that paid, and whether one ends its work, or fails, instead of waiting for a stop. */
export const working = { steps: 0, ends: false, fails: false };

/** Works until the step's signal is aborted. */
const untilAborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(new Error("the step was stopped"));
      },
      {
        once: true,
      },
    );
  });

const PAYS = {
  timeout: seconds(30),
  description: "Pays a service",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { question: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
} as const;

/** What a paid step that works on does. */
class PaidWork {
  constructor(
    private readonly spendRecorder: SpendRecorder,
    private readonly executionContext: ExecutionContext,
  ) {}
  execute(_input: {
    readonly question: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowFinishTextDto> {
    this.spendRecorder.record({ service: "pay-api", cost: usd(1) });
    working.steps += 1;
    if (working.fails) return Promise.reject(new Error("the service is down"));
    return working.ends
      ? Promise.resolve({ text: "done" })
      : untilAborted(this.executionContext.signal);
  }
}

@Action({ name: "paid-work-action", ...PAYS, deps: [SpendRecorder, ExecutionContext] })
class PaidWorkAction extends PaidWork {}

@Action({
  name: "paid-again-action",
  ...PAYS,
  output: WorkflowStartTextDto,
  deps: [SpendRecorder, ExecutionContext],
})
class PaidAgainAction extends PaidWork {}

@Action({ name: "other-paid-work-action", ...PAYS, deps: [SpendRecorder, ExecutionContext] })
class OtherPaidWorkAction extends PaidWork {}

/** Pays ten and ends: what it paid is in its own execution's checkpoint when the next step is stopped. */
@Action({
  name: "paid-and-ended-action",
  ...PAYS,
  output: WorkflowStartTextDto,
  deps: [SpendRecorder],
})
class PaidAndEndedAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(input: {
    readonly question: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowStartTextDto> {
    this.spendRecorder.record({ service: "pay-api", cost: usd(10) });
    return Promise.resolve({ text: input.question.text });
  }
}

/** One answer of what the branches gave. */
@Action({
  name: "merge-action",
  timeout: seconds(30),
  description: "Merges the branches' answers",
  effect: "read-only",
  input: { answers: listOf(WorkflowFinishTextDto) },
  output: WorkflowFinishTextDto,
})
class MergeAction {
  execute(_input: {
    readonly answers: Tracked<readonly WorkflowFinishTextDto[]>;
  }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "merged" });
  }
}

@Action({ name: "pays-and-throws-text-action", ...PAYS, deps: [SpendRecorder] })
class PaysAndThrowsTextAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(_input: {
    readonly question: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowFinishTextDto> {
    this.spendRecorder.record({ service: "pay-api", cost: usd(1) });
    // a project's code may throw anything
    const thrown: unknown = "out of stock";
    throw thrown;
  }
}

/** Takes the reservation back, which fails. */
@Action({
  name: "fails-to-release-action",
  timeout: seconds(30),
  description: "Fails to take the reservation back",
  effect: "idempotent",
  input: { reserved: WorkflowFinishTextDto },
  deps: [FencedEffectRepository],
})
class FailsToReleaseAction {
  execute(_input: { readonly reserved: Tracked<WorkflowFinishTextDto> }): Promise<void> {
    return Promise.reject(new Error("the desk is closed"));
  }
}

@Action({
  name: "paid-reserve-action",
  ...PAYS,
  compensateWith: FailsToReleaseAction,
  deps: [SpendRecorder],
})
class PaidReserveAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(input: {
    readonly question: Tracked<WorkflowStartTextDto>;
  }): Promise<WorkflowFinishTextDto> {
    this.spendRecorder.record({ service: "pay-api", cost: usd(1) });
    return Promise.resolve({ text: input.question.text });
  }
}

@Action({
  name: "declines-action",
  timeout: seconds(30),
  description: "Declines the reservation",
  effect: "read-only",
  input: { reserved: WorkflowFinishTextDto },
  output: WorkflowFinishTextDto,
})
class DeclinesAction {
  execute(_input: {
    readonly reserved: Tracked<WorkflowFinishTextDto>;
  }): Promise<WorkflowFinishTextDto> {
    return Promise.reject(new Error("declined"));
  }
}

const START = { description: "A question", input: WorkflowStartTextDto } as const;
const FINISH = { description: "Never reached", output: WorkflowFinishTextDto } as const;
const WORKFLOW = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@WorkflowStart({ name: "paid-work-workflow-start", ...START })
export class PaidWorkStart {}
@WorkflowStart({ name: "paid-branches-workflow-start", ...START })
export class PaidBranchesStart {}
@WorkflowStart({ name: "thrown-text-workflow-start", ...START })
export class ThrownTextStart {}
@WorkflowFinish({ name: "paid-work-workflow-finish", ...FINISH })
class PaidWorkFinish {}
@WorkflowFinish({ name: "paid-branches-workflow-finish", ...FINISH })
class PaidBranchesFinish {}
@WorkflowFinish({ name: "thrown-text-workflow-finish", ...FINISH })
class ThrownTextFinish {}

@Workflow({
  name: "paid-work-workflow",
  ...WORKFLOW,
  flow: [onStart(PaidWorkStart)
    .toAction(PaidWorkAction)
    .toFinish(PaidWorkFinish)],
})
class PaidWorkWorkflow {}

@Workflow({
  name: "paid-branches-workflow",
  ...WORKFLOW,
  flow: [
    onStart(PaidBranchesStart)
      .inParallel([toAction(PaidWorkAction), toAction(OtherPaidWorkAction)])
      .joinQuorum({ min: 1 })
      .toAction(MergeAction)
      .toFinish(PaidBranchesFinish),
  ],
})
class PaidBranchesWorkflow {}

@Workflow({
  name: "thrown-text-workflow",
  ...WORKFLOW,
  flow: [onStart(ThrownTextStart)
    .toAction(PaysAndThrowsTextAction)
    .toFinish(ThrownTextFinish)],
})
class ThrownTextWorkflow {}

@WorkflowStart({ name: "paid-steps-workflow-start", ...START })
export class PaidStepsStart {}
@WorkflowFinish({ name: "paid-steps-workflow-finish", ...FINISH })
class PaidStepsFinish {}

/** A step that ended before the one that is stopped. */
@Workflow({
  name: "paid-steps-workflow",
  ...WORKFLOW,
  flow: [onStart(PaidStepsStart)
    .toAction(PaidAndEndedAction)
    .toAction(PaidWorkAction)
    .toFinish(PaidStepsFinish)],
})
class PaidStepsWorkflow {}

@WorkflowStart({ name: "paid-steps-child-workflow-start", ...START })
export class PaidStepsChildStart {}
@WorkflowFinish({ name: "paid-steps-child-workflow-finish", ...FINISH })
class PaidStepsChildFinish {}

@Workflow({
  name: "paid-steps-child-workflow",
  ...WORKFLOW,
  flow: [onStart(PaidStepsChildStart)
    .toWorkflow(PaidStepsWorkflow)
    .toFinish(PaidStepsChildFinish)],
})
class PaidStepsChildWorkflow {}

@WorkflowStart({ name: "far-steps-workflow-start", ...START })
class FarStepsStart {}
@WorkflowFinish({ name: "far-steps-workflow-finish", ...FINISH })
class FarStepsFinish {}

/** The same steps in a child that any instance may run. */
@Workflow({
  name: "far-steps-workflow",
  placement: ChildPlacement.AnyWorker,
  ...WORKFLOW,
  flow: [onStart(FarStepsStart)
    .toAction(PaidAndEndedAction)
    .toAction(PaidWorkAction)
    .toFinish(FarStepsFinish)],
})
class FarStepsWorkflow {}

@WorkflowStart({ name: "far-thrown-text-workflow-start", ...START })
class FarThrownTextStart {}
@WorkflowFinish({ name: "far-thrown-text-workflow-finish", ...FINISH })
class FarThrownTextFinish {}

/** A child that any instance may run, whose second paid step fails. */
@Workflow({
  name: "far-thrown-text-workflow",
  placement: ChildPlacement.AnyWorker,
  ...WORKFLOW,
  flow: [onStart(FarThrownTextStart)
    .toAction(PaidAndEndedAction)
    .toAction(PaysAndThrowsTextAction)
    .toFinish(FarThrownTextFinish)],
})
class FarThrownTextWorkflow {}

@WorkflowStart({ name: "asked-again-workflow-start", ...START })
class AskedAgainStart {}
@WorkflowFinish({
  name: "asked-again-workflow-finish",
  description: "The question again",
  output: WorkflowStartTextDto,
})
class AskedAgainFinish {}

@Workflow({
  name: "asked-again-workflow",
  ...WORKFLOW,
  flow: [onStart(AskedAgainStart)
    .toAction(PaidAndEndedAction)
    .toAction(PaidAgainAction)
    .toFinish(AskedAgainFinish)],
})
class AskedAgainWorkflow {}

@WorkflowStart({ name: "failed-undo-workflow-start", ...START })
class FailedUndoStart {}
@WorkflowFinish({ name: "failed-undo-workflow-finish", ...FINISH })
class FailedUndoFinish {}

/** Reserves, paid; declined; the reservation cannot be taken back. */
@Workflow({
  name: "failed-undo-workflow",
  ...WORKFLOW,
  flow: [
    onStart(FailedUndoStart)
      .toAction(PaidReserveAction)
      .toAction(DeclinesAction)
      .toFinish(FailedUndoFinish),
  ],
})
class FailedUndoWorkflow {}

@WorkflowStart({ name: "middle-workflow-start", ...START })
class MiddleStart {}
@WorkflowFinish({ name: "middle-workflow-finish", ...FINISH })
class MiddleFinish {}

/** A child between the root and the child whose undo fails. */
@Workflow({
  name: "middle-workflow",
  ...WORKFLOW,
  flow: [onStart(MiddleStart)
    .toWorkflow(FailedUndoWorkflow)
    .toFinish(MiddleFinish)],
})
class MiddleWorkflow {}

@WorkflowStart({ name: "failed-undo-child-workflow-start", ...START })
export class FailedUndoChildStart {}
@WorkflowStart({ name: "paid-child-workflow-start", ...START })
export class PaidChildStart {}
@WorkflowStart({ name: "paid-steps-grandchild-workflow-start", ...START })
export class PaidStepsGrandchildStart {}
@WorkflowStart({ name: "far-child-workflow-start", ...START })
export class FarChildStart {}
@WorkflowStart({ name: "far-failing-child-workflow-start", ...START })
export class FarFailingChildStart {}
@WorkflowStart({ name: "two-children-workflow-start", ...START })
export class TwoChildrenStart {}
@WorkflowStart({ name: "thrown-text-child-workflow-start", ...START })
export class ThrownTextChildStart {}
@WorkflowFinish({ name: "paid-child-workflow-finish", ...FINISH })
class PaidChildFinish {}

@Workflow({
  name: "paid-child-workflow",
  ...WORKFLOW,
  flow: [
    onStart(PaidChildStart)
      .toWorkflow(PaidBranchesWorkflow)
      .toFinish(PaidChildFinish),
    onStart(FailedUndoChildStart)
      .toWorkflow(MiddleWorkflow)
      .toFinish(PaidChildFinish),
    onStart(PaidStepsGrandchildStart)
      .toWorkflow(PaidStepsChildWorkflow)
      .toFinish(PaidChildFinish),
    onStart(FarChildStart)
      .toWorkflow(FarStepsWorkflow)
      .toFinish(PaidChildFinish),
    onStart(FarFailingChildStart)
      .toWorkflow(FarThrownTextWorkflow)
      .toFinish(PaidChildFinish),
    onStart(TwoChildrenStart)
      .toWorkflow(AskedAgainWorkflow)
      .toWorkflow(PaidWorkWorkflow)
      .toFinish(PaidChildFinish),
    onStart(ThrownTextChildStart)
      .toWorkflow(ThrownTextWorkflow)
      .toFinish(PaidChildFinish),
  ],
})
class PaidChildWorkflow {}

@WorkflowStart({ name: "far-pair-workflow-start", ...START })
export class FarPairStart {}
@WorkflowFinish({ name: "far-pair-workflow-finish", ...FINISH })
class FarPairFinish {}
/** A child on any instance beside one on this instance. */
@Workflow({
  name: "far-pair-workflow",
  ...WORKFLOW,
  flow: [
    onStart(FarPairStart)
      .inParallel([toWorkflow(FarStepsWorkflow), toWorkflow(PaidWorkWorkflow)])
      .join()
      .toAction(MergeAction)
      .toFinish(FarPairFinish),
  ],
})
class FarPairWorkflow {}

@Application({
  name: "cancelled-spend-application",
  version: "1.0.0",
  workflows: [
    PaidWorkWorkflow,
    FarPairWorkflow,
    PaidBranchesWorkflow,
    ThrownTextWorkflow,
    PaidStepsWorkflow,
    PaidStepsChildWorkflow,
    FarStepsWorkflow,
    FarThrownTextWorkflow,
    AskedAgainWorkflow,
    FailedUndoWorkflow,
    MiddleWorkflow,
    PaidChildWorkflow,
  ],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
})
export class CancelledSpendApplication {}
