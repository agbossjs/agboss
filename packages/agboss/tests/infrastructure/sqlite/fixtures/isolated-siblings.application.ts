import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Application } from "../../../../src/application/application.js";
import { Text } from "../../../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../../src/index.js";
import { days, hours } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toAction, toWorkflow } from "../../../helpers/flow.js";
import {
  HeldDto,
  IsolatedBeforeAction,
  IsolatedBothBranchesAction,
} from "./isolated-work.application.js";
import {
  IsolatedItemWorkflowFinish,
  IsolatedProcessStorage,
  IsolatedRunChildWorkflow,
} from "./isolated-worker.application.js";

/**
 * #1616: an `IsolatedWorker` child one of whose branches waits for a child while others have steps of their own. `sibling`: a branch of two
 * steps, the second begun while the other branch waits. `between`: two steps at once in one process, the second behind the first where the
 * instance has one step slot (`AGBOSS_TEST_STEPS`).
 */
const options = {
  defaults: { actions: { timeout: hours(1) } },
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
} as const;
const { IsolatedWorker } = ChildPlacement;

const path = (): string => join(process.env.AGBOSS_ISOLATED_TEST_DIR ?? "", "probe.log");
const log = (phase: string): void => {
  appendFileSync(path(), `${JSON.stringify({ pid: process.pid, phase })}\n`);
};
const isLogged = (phase: string): boolean =>
  existsSync(path()) && readFileSync(path(), "utf8").includes(`"phase":"${phase}"`);

const step = {
  timeout: hours(1),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
} as const;

@Action({
  ...step,
  name: "isolated-second-action",
  description: "The second step of the branch in the child's own process",
  output: HeldDto,
})
export class IsolatedSecondAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<HeldDto> {
    log("second");
    return Promise.resolve({ held: input.item.name });
  }
}

export class FirstDto {
  @Text({ prompt: "the item the first step worked on" })
  first!: string;
}

@Action({
  ...step,
  name: "isolated-first-action",
  description: "Works while the other step waits behind it and the child is queued",
  output: FirstDto,
})
export class IsolatedFirstAction {
  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<FirstDto> {
    log("work-start");
    await sleep(input.item.delay);
    log("work-end");
    return { first: input.item.name };
  }
}

@Action({
  ...step,
  name: "isolated-behind-action",
  description: "Works until the child of the other branch has begun",
  output: HeldDto,
})
export class IsolatedBehindAction {
  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<HeldDto> {
    log("work-start");
    while (!isLogged("start")) await sleep(20);
    log("work-end");
    return { held: input.item.name };
  }
}

@Action({
  timeout: hours(1),
  name: "isolated-three-branches-action",
  description: "Joins the two steps and the child",
  effect: "read-only",
  input: { first: FirstDto, own: HeldDto, result: ItemResultDto },
  output: ItemResultDto,
})
export class IsolatedThreeBranchesAction {
  execute(input: {
    readonly first: Tracked<FirstDto>;
    readonly own: Tracked<HeldDto>;
    readonly result: Tracked<ItemResultDto>;
  }): Promise<ItemResultDto> {
    return Promise.resolve({
      name: `${input.first.first}+${input.own.held}+${input.result.name}`,
    });
  }
}

@WorkflowStart({ name: "isolated-inline-workflow-start", description: "One item", input: ItemDto })
export class IsolatedInlineWorkflowStart {}

@WorkflowFinish({ name: "isolated-inline-workflow-finish", description: "Held", output: HeldDto })
export class IsolatedInlineWorkflowFinish {}

/** Runs in its caller's process: two steps, one after the other. */
@Workflow({
  ...options,
  name: "isolated-inline-workflow",
  flow: [
    onStart(IsolatedInlineWorkflowStart)
      .toAction(IsolatedBeforeAction)
      .toAction(IsolatedSecondAction)
      .toFinish(IsolatedInlineWorkflowFinish),
  ],
})
export class IsolatedInlineWorkflow {}

@WorkflowStart({ name: "isolated-sibling-workflow-start", description: "One item", input: ItemDto })
export class IsolatedSiblingWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-sibling-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedSiblingWorkflowStart)
      .inParallel([toWorkflow(IsolatedInlineWorkflow), toWorkflow(IsolatedRunChildWorkflow)])
      .join()
      .toAction(IsolatedBothBranchesAction)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedSiblingWorkflow {}

@WorkflowStart({
  name: "isolated-sibling-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedSiblingRootWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-sibling-root-workflow",
  flow: [
    onStart(IsolatedSiblingRootWorkflowStart)
      .toWorkflow(IsolatedSiblingWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedSiblingRootWorkflow {}

@WorkflowStart({ name: "isolated-between-workflow-start", description: "One item", input: ItemDto })
export class IsolatedBetweenWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-between-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedBetweenWorkflowStart)
      .inParallel([
        toAction(IsolatedFirstAction),
        toAction(IsolatedBehindAction),
        toWorkflow(IsolatedRunChildWorkflow),
      ])
      .join()
      .toAction(IsolatedThreeBranchesAction)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedBetweenWorkflow {}

@WorkflowStart({
  name: "isolated-between-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedBetweenRootWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-between-root-workflow",
  flow: [
    onStart(IsolatedBetweenRootWorkflowStart)
      .toWorkflow(IsolatedBetweenWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedBetweenRootWorkflow {}

@Application({
  name: "isolated-siblings-application",
  version: "1.0.0",
  workflows: [IsolatedSiblingRootWorkflow, IsolatedBetweenRootWorkflow],
  isolatedWorker: { entry: import.meta.url },
  executionLimits: { maxConcurrentSteps: Number(process.env.AGBOSS_TEST_STEPS ?? "4") },
  budgets: TEST_BUDGETS,
  storage: IsolatedProcessStorage,
})
export class IsolatedSiblingsApplication {}

export default IsolatedSiblingsApplication;
