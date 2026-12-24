import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { Integer, Text } from "../../../src/dto/index.js";
import {
  Action,
  Application,
  DecidedBy,
  ExecutionContext,
  Idempotency,
  listOf,
  Router,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onAction, onStart, toAction, toFinish } from "../../flow/fixtures/paths.js";

/** Workflows whose counters are easy to rebuild wrongly: side paths of several steps, launches in a loop, failed joins. */

export class RoundsDto {
  @Integer({ prompt: "how many rounds" })
  rounds!: number;
}
export class PieceDto {
  @Text({ prompt: "the piece" })
  name!: string;
}
export class DonePieceDto {
  @Text({ prompt: "the piece done" })
  name!: string;
}
export class RoundDoneDto {
  @Integer({ prompt: "the rounds so far" })
  round!: number;
}

const common = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { actions: { timeout: seconds(30) } },
} as const;
const readOnly = { effect: "read-only", timeout: seconds(30) } as const;

@WorkflowFinish({ name: "rounds-workflow-finish", description: "Done", output: RoundDoneDto })
export class RoundsWorkflowFinish {}
@WorkflowFinish({
  name: "rounds-side-workflow-finish",
  description: "Gave up",
  output: RoundDoneDto,
})
export class RoundsSideWorkflowFinish {}

@Action({
  ...readOnly,
  name: "first-aid-action",
  description: "Reacts",
  input: { rounds: RoundsDto },
})
export class FirstAidAction {
  execute(): void {
    // the first visit of a side path: it gives nothing
  }
}
@Action({
  ...readOnly,
  name: "second-aid-action",
  description: "Reacts further",
  input: { rounds: RoundsDto },
  output: RoundDoneDto,
})
export class SecondAidAction {
  execute(): RoundDoneDto {
    return { round: 0 };
  }
}

@WorkflowStart({ name: "side-rounds-workflow-start", description: "Fails", input: RoundsDto })
export class SideRoundsStart {}
@Action({
  ...readOnly,
  name: "breaks-action",
  description: "Fails",
  input: { rounds: RoundsDto },
  output: RoundDoneDto,
})
export class BreaksAction {
  execute(): never {
    throw new Error("broken");
  }
}
/** A failure whose side path has two steps before its finish. */
@Workflow({
  ...common,
  name: "side-rounds-workflow",
  flow: [
    onStart(SideRoundsStart)
      .toAction(BreaksAction)
      .onError(
        StepError,
        toAction(FirstAidAction).toAction(SecondAidAction).toFinish(RoundsSideWorkflowFinish),
      )
      .toFinish(RoundsWorkflowFinish),
  ],
})
export class SideRoundsWorkflow {}

@WorkflowStart({ name: "limit-rounds-workflow-start", description: "Turns", input: RoundsDto })
export class LimitRoundsStart {}
@Action({
  ...readOnly,
  name: "turn-action",
  description: "One turn",
  input: { rounds: RoundsDto },
  output: RoundDoneDto,
})
export class TurnAction {
  execute(): RoundDoneDto {
    return { round: 1 };
  }
}
@Router({
  name: "turn-router",
  description: "Turns again",
  decidedBy: DecidedBy.Code,
  maxVisits: 100,
  input: { done: RoundDoneDto },
  routes: [TurnAction, RoundsWorkflowFinish],
})
export class TurnRouter {
  route(): unknown {
    return TurnAction;
  }
}
/** A loop the steps limit ends, with a reaction of two actions the limit never counts. */
@Workflow({
  ...common,
  name: "limit-rounds-workflow",
  executionLimits: { maxSteps: 7 },
  flow: [
    onStart(LimitRoundsStart).toAction(TurnAction),
    onAction(TurnAction)
      .toRouter(TurnRouter)
      .onError(
        LimitError.Steps,
        toAction(FirstAidAction).toAction(SecondAidAction).toFinish(RoundsSideWorkflowFinish),
      )
      .onRoute(toAction(TurnAction))
      .onRoute(toFinish(RoundsWorkflowFinish)),
  ],
})
export class LimitRoundsWorkflow {}

@WorkflowStart({
  name: "launch-rounds-workflow-start",
  description: "Rounds of pieces",
  input: RoundsDto,
})
export class LaunchRoundsStart {}
@Action({
  ...readOnly,
  name: "deal-action",
  description: "Deals the pieces of a round",
  input: { rounds: RoundsDto },
  output: listOf(PieceDto),
})
export class DealAction {
  execute(): PieceDto[] {
    return [{ name: "a" }, { name: "b" }, { name: "c" }];
  }
}
@Action({
  ...readOnly,
  name: "piece-action",
  description: "Does a piece",
  input: { piece: PieceDto },
  output: DonePieceDto,
})
export class PieceAction {
  execute({ piece }: { readonly piece: Tracked<PieceDto> }): DonePieceDto {
    return { name: piece.name };
  }
}
@Action({
  ...readOnly,
  name: "round-action",
  description: "Ends a round",
  input: { rounds: RoundsDto, done: listOf(DonePieceDto) },
  output: RoundDoneDto,
  deps: [ExecutionContext],
})
export class RoundAction {
  constructor(private readonly context: ExecutionContext) {}
  execute(): RoundDoneDto {
    return { round: this.context.step.visitNumber };
  }
}
@Router({
  name: "round-router",
  description: "Another round or the end",
  decidedBy: DecidedBy.Code,
  maxVisits: 10,
  input: { rounds: RoundsDto, done: RoundDoneDto },
  routes: [DealAction, RoundsWorkflowFinish],
})
export class RoundRouter {
  route({ rounds, done }: { rounds: RoundsDto; done: RoundDoneDto }): unknown {
    return done.round < rounds.rounds ? DealAction : RoundsWorkflowFinish;
  }
}
/** A launch per item inside a loop. */
@Workflow({
  ...common,
  name: "launch-rounds-workflow",
  flow: [
    onStart(LaunchRoundsStart).toAction(DealAction),
    onAction(DealAction)
      .forEachItem(toAction(PieceAction), { takeFirst: 4 })
      .join()
      .toAction(RoundAction)
      .toRouter(RoundRouter)
      .onRoute(toAction(DealAction))
      .onRoute(toFinish(RoundsWorkflowFinish)),
  ],
})
export class LaunchRoundsWorkflow {}

@WorkflowStart({ name: "copy-rounds-workflow-start", description: "Two of one", input: RoundsDto })
export class CopyRoundsStart {}
@Action({
  ...readOnly,
  name: "copy-action",
  description: "The first copy answers, the second fails",
  input: { rounds: RoundsDto },
  output: DonePieceDto,
  deps: [ExecutionContext],
})
export class CopyAction {
  constructor(private readonly context: ExecutionContext) {}
  execute(): DonePieceDto {
    if (this.context.step.copyNumber === 2) throw new Error("the second copy fails");
    return { name: this.context.step.nodeId };
  }
}
@Action({
  ...readOnly,
  name: "copies-done-action",
  description: "Reads what the quorum took",
  input: { rounds: RoundsDto, done: listOf(DonePieceDto) },
  output: RoundDoneDto,
})
export class CopiesDoneAction {
  execute(): RoundDoneDto {
    return { round: 1 };
  }
}
/** One of two copies is enough: the other one's failure is no failure of the launch. */
@Workflow({
  ...common,
  name: "copy-rounds-workflow",
  flow: [
    onStart(CopyRoundsStart)
      .inParallel([toAction(CopyAction), toAction(CopyAction)])
      .joinQuorum({ min: 1 })
      .toAction(CopiesDoneAction)
      .toFinish(RoundsWorkflowFinish),
  ],
})
export class CopyRoundsWorkflow {}

@WorkflowStart({
  name: "missed-rounds-workflow-start",
  description: "Never enough",
  input: RoundsDto,
})
export class MissedRoundsStart {}
/** Two of two are needed and one fails: the launch fails with an error none of its steps has. */
@Workflow({
  ...common,
  name: "missed-rounds-workflow",
  flow: [
    onStart(MissedRoundsStart)
      .inParallel([toAction(CopyAction), toAction(CopyAction)])
      .joinQuorum({ min: 2 })
      .onError(
        StepError.QuorumNotReached,
        toAction(FirstAidAction).toAction(SecondAidAction).toFinish(RoundsSideWorkflowFinish),
      )
      .toAction(CopiesDoneAction)
      .toFinish(RoundsWorkflowFinish),
  ],
})
export class MissedRoundsWorkflow {}

@WorkflowStart({ name: "undo-rounds-workflow-start", description: "Undone", input: RoundsDto })
export class UndoRoundsStart {}
@Action({
  name: "give-back-action",
  description: "Gives the piece back",
  effect: "idempotent",
  timeout: seconds(30),
  input: { rounds: RoundsDto },
  deps: [Idempotency, ExecutionContext],
})
export class GiveBackAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly context: ExecutionContext,
  ) {}
  async execute(): Promise<void> {
    await this.idempotency.runOnce({
      name: "give-back",
      key: this.context.step.idempotencyKey,
      fingerprint: {},
      ttl: hours(24),
      execute: () => "given back",
    });
  }
}
@Action({
  name: "take-action",
  description: "Takes a piece",
  effect: "at-least-once",
  reason: "a test double",
  timeout: seconds(30),
  input: { rounds: RoundsDto },
  compensateWith: GiveBackAction,
})
export class TakeAction {
  execute(): void {
    // nothing real is taken
  }
}
/** A failure after an undoable step, whose side path runs the undo as its own visit: no step of the limit. */
@Workflow({
  ...common,
  name: "undo-rounds-workflow",
  flow: [
    onStart(UndoRoundsStart)
      .toAction(TakeAction)
      .toAction(BreaksAction)
      .onError(
        StepError,
        toAction(GiveBackAction).toAction(SecondAidAction).toFinish(RoundsSideWorkflowFinish),
      )
      .toFinish(RoundsWorkflowFinish),
  ],
})
export class UndoRoundsWorkflow {}

@WorkflowStart({ name: "over-rounds-workflow-start", description: "Too many", input: RoundsDto })
export class OverRoundsStart {}
/** More items than the launch takes: nothing is launched, and no step has the error. */
@Workflow({
  ...common,
  name: "over-rounds-workflow",
  flow: [
    onStart(OverRoundsStart)
      .toAction(DealAction)
      .forEachItem(toAction(PieceAction), { maxItems: 2 })
      .join()
      .onError(
        LimitError.Items,
        toAction(FirstAidAction).toAction(SecondAidAction).toFinish(RoundsSideWorkflowFinish),
      )
      .toAction(RoundAction)
      .toFinish(RoundsWorkflowFinish),
  ],
})
export class OverRoundsWorkflow {}

@Application({
  name: "fork-paths-application",
  version: "1.0.0",
  workflows: [
    SideRoundsWorkflow,
    LimitRoundsWorkflow,
    LaunchRoundsWorkflow,
    CopyRoundsWorkflow,
    MissedRoundsWorkflow,
    UndoRoundsWorkflow,
    OverRoundsWorkflow,
  ],
  budgets: TEST_BUDGETS,
})
export class ForkPathsApplication {}
