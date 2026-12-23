import { LimitError } from "../../../../src/core/error-families/limit-errors.js";
import { Text } from "../../../../src/dto/index.js";
import {
  Action,
  DecidedBy,
  Router,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { days, hours, seconds } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { WorkflowStartTextDto } from "../../../flow/fixtures/dtos.js";
import { BatchWorkflow } from "../../../flow/runtime/fixtures/tree-batch.workflow.js";
import { CountdownWorkflow } from "../../../flow/runtime/fixtures/recursion.workflow.js";
import { onAction, onStart, toAction, toFinish } from "../../../helpers/flow.js";

/**
 * #1318c: the workflows whose limits and history keep-time the profiles of this directory change —
 * a loop of actions bounded by `maxSteps` (the action counts as a step, #1278b), a recursion bounded
 * by `maxDepth` and a tree whose cap is `maxConcurrency` (the last two are the fixtures of #264), and a workflow
 * whose history is kept for 90 days.
 */

export class LimitsDto {
  @Text({ prompt: "the spin" })
  text!: string;
}

@WorkflowStart({
  name: "limits-spin-workflow-start",
  description: "A spin",
  input: WorkflowStartTextDto,
})
export class LimitsSpinStart {}

@Action({
  timeout: seconds(30),
  name: "limits-spin-action",
  description: "Does one turn",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: LimitsDto,
})
export class LimitsSpinAction {
  async execute(): Promise<LimitsDto> {
    return { text: "again" };
  }
}

@WorkflowFinish({ name: "limits-spin-workflow-finish", description: "Done", output: LimitsDto })
export class LimitsSpinFinish {}

/** Always turns again: only `maxVisits` (100) and `maxSteps` end the loop. */
@Router({
  name: "limits-spin-router",
  description: "Turns again",
  decidedBy: DecidedBy.Code,
  maxVisits: 100,
  input: { spin: LimitsDto },
  routes: [LimitsSpinAction, LimitsSpinFinish],
})
export class LimitsSpinRouter {
  route(): unknown {
    return LimitsSpinAction;
  }
}

/** Takes the steps limit for the one step that runs first and can never be refused (#1455, S5). */
@Action({
  name: "limits-prepare-action",
  description: "Prepares the spin",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
})
export class LimitsPrepareAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "limits-rescue-action",
  description: "Reacts to the steps limit of the first step",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: LimitsDto,
})
export class LimitsRescueAction {
  async execute(): Promise<LimitsDto> {
    return { text: "rescued" };
  }
}

/**
 * Declares 40 steps: a loop of an action and a router runs 19 turns before the limit stops it. A
 * `maxSteps` below the worst case is an error unless the flow takes the steps limit (#1455, S5):
 * the first step does, and it can never be the refused one, so the loop's own refusal stays
 * uncaught — the run is stopped with `LimitError.Steps`.
 */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "limits-spin-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  executionLimits: { maxSteps: 40 },
  flow: [
    onStart(LimitsSpinStart)
      .toAction(LimitsPrepareAction)
      .onError(LimitError.Steps, toAction(LimitsRescueAction).toFinish(LimitsSpinFinish))
      .toAction(LimitsSpinAction),
    onAction(LimitsSpinAction)
      .toRouter(LimitsSpinRouter)
      .onRoute(toAction(LimitsSpinAction))
      .onRoute(toFinish(LimitsSpinFinish)),
  ],
})
export class LimitsSpinWorkflow {}

@WorkflowStart({
  name: "limits-kept-workflow-start",
  description: "A note",
  input: WorkflowStartTextDto,
})
export class LimitsKeptStart {}

@Action({
  timeout: seconds(30),
  name: "limits-kept-action",
  description: "Writes the note",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: LimitsDto,
})
export class LimitsKeptAction {
  async execute(): Promise<LimitsDto> {
    return { text: "written" };
  }
}

@WorkflowFinish({ name: "limits-kept-workflow-finish", description: "Done", output: LimitsDto })
export class LimitsKeptFinish {}

/** Its history is kept for 90 days. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "limits-kept-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: days(90),
  flow: [onStart(LimitsKeptStart).toAction(LimitsKeptAction).toFinish(LimitsKeptFinish)],
})
export class LimitsKeptWorkflow {}

@Application({
  name: "limits-config-application",
  version: "1.0.0",
  workflows: [LimitsSpinWorkflow, LimitsKeptWorkflow, CountdownWorkflow, BatchWorkflow],
  retention: { executionRecords: hours(24) },
  budgets: TEST_BUDGETS,
})
export class LimitsApplication {}

export { BatchWorkflow, CountdownWorkflow };
