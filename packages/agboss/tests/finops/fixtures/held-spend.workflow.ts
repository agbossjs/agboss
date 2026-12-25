/**
 * #1872: steps that pay a service and then meet a hold the first time they run — on the main path, in a branch beside one
 * that ends, in a child — and an undo that pays and is held after another undo paid.
 */
import { damagedCall } from "../../../src/app/hold-reason.js";
import { Application } from "../../../src/application/application.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  FencedEffectRepository,
  SpendRecorder,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  type Tracked,
} from "../../../src/index.js";
import { days, seconds, Ttl, usd } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction } from "../../helpers/flow.js";

/** Who paid, in order; whether the next step that can be held is; and what a branch waits for before it is. */
export const payments = {
  made: [] as string[],
  isHeld: true,
  beside: undefined as (() => Promise<void>) | undefined,
};

const PAID = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { question: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [SpendRecorder],
} as const;

interface Question {
  readonly question: Tracked<WorkflowStartTextDto>;
}

/** Pays one dollar as `name`. */
function pay(spendRecorder: SpendRecorder, name: string): void {
  spendRecorder.record({ service: "pay-api", cost: usd(1) });
  payments.made.push(name);
}

/** Meets a stored call that no key opens, until the hold is lifted. */
function meetHold(): void {
  if (payments.isHeld) throw damagedCall(new Error("the row is damaged"));
}

@Action({ name: "held-pay-action", description: "Pays, then is held", ...PAID })
class HeldPayAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  async execute(_input: Question): Promise<WorkflowFinishTextDto> {
    pay(this.spendRecorder, "held");
    await payments.beside?.();
    meetHold();
    return { text: "paid" };
  }
}

@Action({ name: "plain-pay-action", description: "Pays", ...PAID })
class PlainPayAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(_input: Question): Promise<WorkflowFinishTextDto> {
    pay(this.spendRecorder, "plain");
    return Promise.resolve({ text: "paid" });
  }
}

@Action({
  name: "join-pay-action",
  timeout: seconds(30),
  description: "Joins the branches' answers",
  effect: "read-only",
  input: { answers: listOf(WorkflowFinishTextDto) },
  output: WorkflowFinishTextDto,
})
class JoinPayAction {
  execute(_input: {
    readonly answers: Tracked<readonly WorkflowFinishTextDto[]>;
  }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "joined" });
  }
}

class FirstReservedDto {
  @Text({ prompt: "the first reservation" })
  text!: string;
}
class SecondReservedDto {
  @Text({ prompt: "the second reservation" })
  text!: string;
}

const UNDO = {
  timeout: seconds(30),
  effect: "idempotent",
  deps: [FencedEffectRepository, SpendRecorder],
} as const;

@Action({
  name: "release-first-action",
  description: "Releases, held at first",
  input: { reserved: FirstReservedDto },
  ...UNDO,
})
class ReleaseFirstAction {
  constructor(
    _effects: FencedEffectRepository,
    private readonly spendRecorder: SpendRecorder,
  ) {}
  async execute(_input: { readonly reserved: Tracked<FirstReservedDto> }): Promise<void> {
    pay(this.spendRecorder, "release-first");
    await Promise.resolve();
    meetHold();
  }
}

@Action({
  name: "release-second-action",
  description: "Releases",
  input: { reserved: SecondReservedDto },
  ...UNDO,
})
class ReleaseSecondAction {
  constructor(
    _effects: FencedEffectRepository,
    private readonly spendRecorder: SpendRecorder,
  ) {}
  execute(_input: { readonly reserved: Tracked<SecondReservedDto> }): Promise<void> {
    pay(this.spendRecorder, "release-second");
    return Promise.resolve();
  }
}

class Reserves {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(input: Question): Promise<{ text: string }> {
    pay(this.spendRecorder, "reserve");
    return Promise.resolve({ text: input.question.text });
  }
}

@Action({
  name: "reserve-first-action",
  description: "Reserves",
  ...PAID,
  output: FirstReservedDto,
  compensateWith: ReleaseFirstAction,
})
class ReserveFirstAction extends Reserves {}

@Action({
  name: "reserve-second-action",
  description: "Reserves",
  ...PAID,
  output: SecondReservedDto,
  compensateWith: ReleaseSecondAction,
})
class ReserveSecondAction extends Reserves {}

@Action({
  name: "paid-decline-action",
  description: "Pays and declines",
  ...PAID,
  input: { first: FirstReservedDto, second: SecondReservedDto },
})
class PaidDeclineAction {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(_input: {
    readonly first: Tracked<FirstReservedDto>;
    readonly second: Tracked<SecondReservedDto>;
  }): Promise<WorkflowFinishTextDto> {
    pay(this.spendRecorder, "decline");
    return Promise.reject(new Error("declined"));
  }
}

const START = { description: "A question", input: WorkflowStartTextDto } as const;
const FINISH = { description: "The answer", output: WorkflowFinishTextDto } as const;
const WORKFLOW = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@WorkflowStart({ name: "held-step-workflow-start", ...START })
export class HeldStepStart {}
@WorkflowFinish({ name: "held-step-workflow-finish", ...FINISH })
class HeldStepFinish {}

@Workflow({
  name: "held-step-workflow",
  ...WORKFLOW,
  flow: [onStart(HeldStepStart)
    .toAction(HeldPayAction)
    .toFinish(HeldStepFinish)],
})
class HeldStepWorkflow {}

@WorkflowStart({ name: "held-branch-workflow-start", ...START })
export class HeldBranchStart {}
@WorkflowFinish({ name: "held-branch-workflow-finish", ...FINISH })
class HeldBranchFinish {}

@Workflow({
  name: "held-branch-workflow",
  ...WORKFLOW,
  flow: [
    onStart(HeldBranchStart)
      .inParallel([toAction(PlainPayAction), toAction(HeldPayAction)])
      .joinQuorum({ min: 2 })
      .toAction(JoinPayAction)
      .toFinish(HeldBranchFinish),
  ],
})
class HeldBranchWorkflow {}

@WorkflowStart({ name: "held-undo-workflow-start", ...START })
export class HeldUndoStart {}
@WorkflowFinish({ name: "held-undo-workflow-finish", ...FINISH })
class HeldUndoFinish {}

@Workflow({
  name: "held-undo-workflow",
  ...WORKFLOW,
  flow: [
    onStart(HeldUndoStart)
      .toAction(ReserveFirstAction)
      .toAction(ReserveSecondAction)
      .toAction(PaidDeclineAction)
      .toFinish(HeldUndoFinish),
  ],
})
class HeldUndoWorkflow {}

@WorkflowStart({ name: "held-child-workflow-start", ...START })
export class HeldChildStart {}
@WorkflowStart({ name: "held-child-undo-workflow-start", ...START })
export class HeldChildUndoStart {}
@WorkflowFinish({ name: "held-child-workflow-finish", ...FINISH })
class HeldChildFinish {}

@Workflow({
  name: "held-child-workflow",
  ...WORKFLOW,
  flow: [
    onStart(HeldChildStart)
      .toWorkflow(HeldBranchWorkflow)
      .toFinish(HeldChildFinish),
    onStart(HeldChildUndoStart)
      .toWorkflow(HeldUndoWorkflow)
      .toFinish(HeldChildFinish),
  ],
})
class HeldChildWorkflow {}

@Application({
  name: "held-spend-application",
  version: "1.0.0",
  workflows: [HeldStepWorkflow, HeldBranchWorkflow, HeldUndoWorkflow, HeldChildWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
})
export class HeldSpendApplication {}
