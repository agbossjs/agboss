/**
 * A child workflow that maps the innermost workflow of `nested-pauses.fixture.ts`, which pauses in two steps, over two orders: two
 * children of one kind wait side by side, at the same question. Its applications have the root of `nested-branches.fixture.ts` too.
 */
import { Application } from "../../../src/application/application.js";
import { toWorkflow } from "../../../src/flow/builder.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { listOf } from "../../../src/flow/dto-wrappers.js";
import { ChildPlacement } from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { BranchesRootWorkflow } from "./nested-branches.fixture.js";
import { NestedDoneDto, NestedLeafWorkflow, NestedStartDto } from "./nested-pauses.fixture.js";

@Action({
  timeout: seconds(30),
  name: "split-orders-action",
  description: "Two orders",
  effect: "read-only",
  input: { start: NestedStartDto },
  output: listOf(NestedStartDto),
})
export class SplitOrdersAction {
  execute(): NestedStartDto[] {
    return [{ orderId: "a" }, { orderId: "b" }];
  }
}

@Action({
  timeout: seconds(30),
  name: "collect-orders-action",
  description: "Both orders",
  effect: "read-only",
  input: { all: listOf(NestedDoneDto) },
  output: NestedDoneDto,
})
export class CollectOrdersAction {
  execute({ all }: { all: NestedDoneDto[] }): NestedDoneDto {
    return { done: all.map((one) => one.done).join(" / ") };
  }
}

const base = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
};

@WorkflowStart({ name: "map-workflow-start", description: "Orders", input: NestedStartDto })
export class MapStart {}
@WorkflowFinish({ name: "map-workflow-finish", description: "Done", output: NestedDoneDto })
export class MapFinish {}
@Workflow({
  ...base,
  name: "map-workflow",
  flow: [
    onStart(MapStart)
      .toAction(SplitOrdersAction)
      .forEachItem(toWorkflow(NestedLeafWorkflow), { takeFirst: 5, maxConcurrency: 2 })
      .join()
      .toAction(CollectOrdersAction)
      .toFinish(MapFinish),
  ],
})
export class MapWorkflow {}

@WorkflowStart({ name: "map-root-workflow-start", description: "Orders", input: NestedStartDto })
export class MapRootStart {}
@WorkflowFinish({ name: "map-root-workflow-finish", description: "Done", output: NestedDoneDto })
export class MapRootFinish {}
@Workflow({
  ...base,
  name: "map-root-workflow",
  flow: [onStart(MapRootStart).toWorkflow(MapWorkflow).toFinish(MapRootFinish)],
})
export class MapRootWorkflow {}

const parts = (placement: ChildPlacement) => ({
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [BranchesRootWorkflow, MapRootWorkflow],
  budgets: TEST_BUDGETS,
  defaults: { workflows: { placement } },
});
@Application({ name: "side-by-side-far-application", ...parts(ChildPlacement.AnyWorker) })
export class SideBySideFarApplication {}
@Application({ name: "side-by-side-near-application", ...parts(ChildPlacement.CurrentProcess) })
export class SideBySideNearApplication {}
