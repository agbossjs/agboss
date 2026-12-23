import {
  Action,
  ExecutionContext,
  Workflow,
  type Tracked,
  Ttl,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";
import {
  MortalExecutionLeaseRepository,
  RecoveryLog,
  StampedExecutionRecordRepository,
} from "../../../infrastructure/fixtures/recovery.workflow.js";
import { onStart, toAction } from "../../../helpers/flow.js";
import {
  ItemDto,
  ItemResultDto,
  ItemsWorkflowStart,
  SummaryWorkflowFinish,
  SummaryAction,
} from "./fan-out.workflow.js";
import { seconds, days } from "../../../../src/units/index.js";

/**
 * #273 S20 (#265): a launch interrupted by its instance's stop — the item "hold" waits until its
 * execution is stopped, the others finish — and continued by another instance: only the
 * interrupted branch runs again, the finished ones' writes come from the checkpoint.
 */

/** How often each item ran, and the signal of each hold. */
export const recoveryRuns: { readonly runs: string[]; holdStarted?: () => void } = { runs: [] };

export function resetRecoveryRuns(): void {
  recoveryRuns.runs.length = 0;
  delete recoveryRuns.holdStarted;
}

@Action({
  timeout: seconds(30),
  name: "recoverable-item-action",
  description: "Processes one item; the first hold waits until the execution stops",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
  deps: [ExecutionContext],
})
export class RecoverableItemAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    const { name } = input.item;
    recoveryRuns.runs.push(name);
    const isFirstHold =
      name === "hold" && recoveryRuns.runs.filter((run) => run === name).length === 1;
    if (!isFirstHold) return Promise.resolve({ name });
    const { signal } = this.executionContext;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(new Error("stopped"));
      });
      recoveryRuns.holdStarted?.();
    });
  }
}

@Workflow({
  name: "launch-recovery-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  executionLimits: { maxSteps: 20 },
  flow: [
    onStart(ItemsWorkflowStart)
      .forEachItem(toAction(RecoverableItemAction), { takeFirst: 10 })
      .join()
      .toAction(SummaryAction)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class LaunchRecoveryWorkflow {}

@Application({
  name: "launch-recovery-application",
  version: "1.0.0",
  workflows: [LaunchRecoveryWorkflow],
  observers: [RecoveryLog],
  providers: [MortalExecutionLeaseRepository, StampedExecutionRecordRepository],
  budgets: TEST_BUDGETS,
})
export class LaunchRecoveryApplication {}
