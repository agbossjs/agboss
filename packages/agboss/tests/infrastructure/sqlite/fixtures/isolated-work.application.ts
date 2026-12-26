import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Application } from "../../../../src/application/application.js";
import { Text } from "../../../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  Ttl,
  Workflow,
  WorkflowStart,
  type Tracked,
} from "../../../../src/index.js";
import { days, hours } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toAction, toWorkflow } from "../../../helpers/flow.js";
import {
  IsolatedItemWorkflowFinish,
  IsolatedProbeAction,
  IsolatedProcessStorage,
  IsolatedRunChildWorkflow,
} from "./isolated-worker.application.js";

/**
 * #1616: `IsolatedWorker` children that work before and after their own child, on an instance of two step slots. `chain`: three depths,
 * each step's work logged (`work-start`, `work-end`), so a test counts how many processes worked at once. `branches`: a child with two
 * branches at once, one a step of its own and one a child.
 */
const options = {
  defaults: { actions: { timeout: hours(1) } },
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
} as const;
const { IsolatedWorker } = ChildPlacement;

/** Works for `ms` (or waits for `release` when held by the driver), and logs its begin and its end. */
async function work(ms: number): Promise<void> {
  const dir = process.env.AGBOSS_ISOLATED_TEST_DIR ?? "";
  const log = (phase: string): void => {
    appendFileSync(join(dir, "probe.log"), `${JSON.stringify({ pid: process.pid, phase })}\n`);
  };
  log("work-start");
  if (process.env.AGBOSS_ISOLATED_TEST_HOLD === "1") {
    const release = join(dir, "release");
    while (!existsSync(release)) await sleep(50);
  }
  if (ms > 0) await sleep(ms);
  log("work-end");
}

@Action({
  timeout: hours(1),
  name: "isolated-before-action",
  description: "Works before the child is launched",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemDto,
})
export class IsolatedBeforeAction {
  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemDto> {
    const { name, delay, outcome } = input.item;
    await work(delay);
    return { name, delay, outcome };
  }
}

@Action({
  timeout: hours(1),
  name: "isolated-after-action",
  description: "Works after the child ended",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto, result: ItemResultDto },
  output: ItemResultDto,
})
export class IsolatedAfterAction {
  async execute(input: {
    readonly item: Tracked<ItemDto>;
    readonly result: Tracked<ItemResultDto>;
  }): Promise<ItemResultDto> {
    await work(input.item.delay);
    return { name: input.result.name };
  }
}

@WorkflowStart({
  name: "isolated-chain-third-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedChainThirdWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-chain-third-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedChainThirdWorkflowStart)
      .toAction(IsolatedBeforeAction)
      .toWorkflow(IsolatedRunChildWorkflow)
      .toAction(IsolatedAfterAction)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedChainThirdWorkflow {}

@WorkflowStart({
  name: "isolated-chain-second-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedChainSecondWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-chain-second-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedChainSecondWorkflowStart)
      .toAction(IsolatedBeforeAction)
      .toWorkflow(IsolatedChainThirdWorkflow)
      .toAction(IsolatedAfterAction)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedChainSecondWorkflow {}

@WorkflowStart({
  name: "isolated-chain-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedChainRootWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-chain-root-workflow",
  flow: [
    onStart(IsolatedChainRootWorkflowStart)
      .toWorkflow(IsolatedChainSecondWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedChainRootWorkflow {}

export class HeldDto {
  @Text({ prompt: "the item its own step held" })
  held!: string;
}

@Action({
  timeout: hours(1),
  name: "isolated-own-branch-action",
  description: "The step of the child's own branch: the probe's work",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: HeldDto,
  deps: [IsolatedProbeAction],
})
export class IsolatedOwnBranchAction {
  constructor(private readonly probe: IsolatedProbeAction) {}

  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<HeldDto> {
    return { held: (await this.probe.execute(input)).name };
  }
}

@Action({
  timeout: hours(1),
  name: "isolated-both-branches-action",
  description: "Joins the two branches",
  effect: "read-only",
  input: { own: HeldDto, result: ItemResultDto },
  output: ItemResultDto,
})
export class IsolatedBothBranchesAction {
  execute(input: {
    readonly own: Tracked<HeldDto>;
    readonly result: Tracked<ItemResultDto>;
  }): Promise<ItemResultDto> {
    return Promise.resolve({ name: `${input.own.held}+${input.result.name}` });
  }
}

@WorkflowStart({
  name: "isolated-branches-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedBranchesWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-branches-workflow",
  placement: IsolatedWorker,
  flow: [
    onStart(IsolatedBranchesWorkflowStart)
      .inParallel([toAction(IsolatedOwnBranchAction), toWorkflow(IsolatedRunChildWorkflow)])
      .join()
      .toAction(IsolatedBothBranchesAction)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedBranchesWorkflow {}

@WorkflowStart({
  name: "isolated-branches-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedBranchesRootWorkflowStart {}

@Workflow({
  ...options,
  name: "isolated-branches-root-workflow",
  flow: [
    onStart(IsolatedBranchesRootWorkflowStart)
      .toWorkflow(IsolatedBranchesWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedBranchesRootWorkflow {}

@Application({
  name: "isolated-work-application",
  version: "1.0.0",
  workflows: [IsolatedChainRootWorkflow, IsolatedBranchesRootWorkflow],
  isolatedWorker: { entry: import.meta.url },
  executionLimits: { maxConcurrentSteps: 2 },
  budgets: TEST_BUDGETS,
  storage: IsolatedProcessStorage,
})
export class IsolatedWorkApplication {}

export default IsolatedWorkApplication;
