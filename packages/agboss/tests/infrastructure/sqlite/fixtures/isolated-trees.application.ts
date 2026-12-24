import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Application } from "../../../../src/application/application.js";
import {
  Action,
  ChildPlacement,
  Ttl,
  Workflow,
  WorkflowStart,
  listOf,
  type Tracked,
} from "../../../../src/index.js";
import { QueueBalancingStrategy } from "../../../../src/models/index.js";
import { days, hours } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import {
  ItemDto,
  SummaryAction,
  SummaryWorkflowFinish,
} from "../../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toWorkflow } from "../../../helpers/flow.js";
import {
  IsolatedItemWorkflowFinish,
  IsolatedProcessStorage,
  IsolatedRunChildWorkflow,
} from "./isolated-worker.application.js";

/**
 * #1616 L5: trees whose every level is an `IsolatedWorker` child, in real processes over one SQLite file, one run of a tenant at work at
 * a time. `nested`: a middle child whose child launches the probe child; `several`: a middle child that waits for three at once. A
 * middle child logs its pid (`middle`), so a test can end its process while it waits.
 */
const options = {
  defaults: { actions: { timeout: hours(1) } },
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
} as const;
const { IsolatedWorker } = ChildPlacement;

@Action({
  timeout: hours(1),
  name: "isolated-middle-action",
  description: "Logs the process of a child that launches children",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemDto,
})
export class IsolatedMiddleAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemDto> {
    const { name, delay, outcome } = input.item;
    appendFileSync(
      join(process.env.AGBOSS_ISOLATED_TEST_DIR ?? "", "probe.log"),
      `${JSON.stringify({ pid: process.pid, phase: "middle", name })}\n`,
    );
    return Promise.resolve({ name, delay, outcome });
  }
}

@WorkflowStart({ name: "isolated-inner-workflow-start", description: "One item", input: ItemDto })
export class IsolatedInnerWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-inner-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedInnerWorkflowStart)
      .toAction(IsolatedMiddleAction)
      .toWorkflow(IsolatedRunChildWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedInnerWorkflow {}

@WorkflowStart({ name: "isolated-outer-workflow-start", description: "One item", input: ItemDto })
export class IsolatedOuterWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-outer-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedOuterWorkflowStart)
      .toAction(IsolatedMiddleAction)
      .toWorkflow(IsolatedInnerWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedOuterWorkflow {}

@WorkflowStart({
  name: "isolated-nested-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedNestedRootWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-nested-root-workflow",
  flow: [
    onStart(IsolatedNestedRootWorkflowStart)
      .toWorkflow(IsolatedOuterWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedNestedRootWorkflow {}

@WorkflowStart({
  name: "isolated-several-workflow-start",
  description: "Items, each run by a child in a process of its own",
  input: listOf(ItemDto),
})
export class IsolatedSeveralWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-several-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedSeveralWorkflowStart)
      .forEachItem(toWorkflow(IsolatedRunChildWorkflow), { takeFirst: 5, maxConcurrency: 3 })
      .join()
      .toAction(SummaryAction)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class IsolatedSeveralWorkflow {}

@WorkflowStart({
  name: "isolated-several-root-workflow-start",
  description: "Items for one child",
  input: listOf(ItemDto),
})
export class IsolatedSeveralRootWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-several-root-workflow",
  flow: [
    onStart(IsolatedSeveralRootWorkflowStart)
      .toWorkflow(IsolatedSeveralWorkflow)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class IsolatedSeveralRootWorkflow {}

@Application({
  name: "isolated-trees-application",
  version: "1.0.0",
  workflows: [IsolatedNestedRootWorkflow, IsolatedSeveralRootWorkflow],
  isolatedWorker: { entry: import.meta.url },
  queueFairness: { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 1 },
  budgets: TEST_BUDGETS,
  storage: IsolatedProcessStorage,
})
export class IsolatedTreesApplication {}

export default IsolatedTreesApplication;
