/**
 * A child workflow whose two branches wait side by side, of a root: the innermost workflow of `nested-pauses.fixture.ts`, which
 * pauses in two steps, and a question of its own. One application runs its children on any instance, the other in its parent's process.
 */
import { Application } from "../../../src/application/application.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Bool, Text } from "../../../src/dto/index.js";
import { toExternalTask, toWorkflow } from "../../../src/flow/builder.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { ChildPlacement } from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { NestedDoneDto, NestedLeafWorkflow, NestedStartDto } from "./nested-pauses.fixture.js";

export class SideDto {
  @Bool({ prompt: "whether the side question is approved" })
  side!: boolean;
}

export class BranchesDto {
  @Text({ prompt: "what was done" })
  done!: string;
}

@ExternalTask({
  name: "side-external-task",
  description: "The question beside",
  input: NestedStartDto,
  output: SideDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
export class SideTask {}

@Action({
  timeout: seconds(30),
  name: "join-branches-action",
  description: "Both branches",
  effect: "read-only",
  input: { leaf: NestedDoneDto, side: SideDto },
  output: BranchesDto,
})
export class JoinBranchesAction {
  execute({ leaf }: { leaf: NestedDoneDto; side: SideDto }): BranchesDto {
    return { done: leaf.done };
  }
}

const base = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
};

@WorkflowStart({ name: "branches-workflow-start", description: "An order", input: NestedStartDto })
export class BranchesStart {}
@WorkflowFinish({ name: "branches-workflow-finish", description: "Done", output: BranchesDto })
export class BranchesFinish {}
@Workflow({
  ...base,
  name: "branches-workflow",
  flow: [
    onStart(BranchesStart)
      .inParallel([toWorkflow(NestedLeafWorkflow), toExternalTask(SideTask)])
      .join()
      .toAction(JoinBranchesAction)
      .toFinish(BranchesFinish),
  ],
})
export class BranchesWorkflow {}

@WorkflowStart({
  name: "branches-root-workflow-start",
  description: "An order",
  input: NestedStartDto,
})
export class BranchesRootStart {}
@WorkflowFinish({ name: "branches-root-workflow-finish", description: "Done", output: BranchesDto })
export class BranchesRootFinish {}
@Workflow({
  ...base,
  name: "branches-root-workflow",
  flow: [onStart(BranchesRootStart).toWorkflow(BranchesWorkflow).toFinish(BranchesRootFinish)],
})
export class BranchesRootWorkflow {}

const parts = (placement: ChildPlacement) => ({
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [BranchesRootWorkflow, BranchesWorkflow],
  budgets: TEST_BUDGETS,
  defaults: { workflows: { placement } },
});
@Application({ name: "branches-far-application", ...parts(ChildPlacement.AnyWorker) })
export class BranchesFarApplication {}
@Application({ name: "branches-near-application", ...parts(ChildPlacement.CurrentProcess) })
export class BranchesNearApplication {}
