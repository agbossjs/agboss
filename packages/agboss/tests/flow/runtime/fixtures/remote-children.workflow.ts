import { StepError } from "../../../../src/core/error-families/step-errors.js";
import {
  Action,
  ApplicationContext,
  ChildPlacement,
  ExecutionContext,
  listOf,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
  Ttl,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";
import { onStart, toFinish, toAction, toWorkflow } from "../../../helpers/flow.js";
import { ItemDto, ItemFailedError, ItemResultDto, SummaryDto } from "./fan-out.workflow.js";
import { hours, days } from "../../../../src/units/index.js";

/**
 * #333 PR 2 — children on any instance (`placement: ChildPlacement.AnyWorker`): a code child
 * (`remote-item-workflow`: one action that logs which instance ran it and what its
 * `ExecutionContext` says, and fails on `outcome: "fail"`), launched per item and once.
 */

/** What one child's step saw: its instance and its place in the tree. */
export interface RemoteReading {
  readonly item: string;
  readonly instanceId: string;
  readonly executionId: string;
  readonly parentExecutionId: string | undefined;
  readonly rootExecutionId: string;
  readonly depth: number;
  readonly itemIndex: number | undefined;
  readonly parentStep: string | undefined;
  readonly rootWorkflow: string;
  readonly threadId: string;
  readonly tenantId: string;
}

export const remoteLog = {
  readings: [] as RemoteReading[],
  /** Holds every child until `release()` (a test that cancels while they run). */
  gate: undefined as Promise<void> | undefined,
  /** The children whose signal aborted at the gate, by item: where they ran. */
  aborted: [] as { readonly item: string; readonly instanceId: string }[],
  /** How many children have reached the gate. */
  waiting: 0,
};

/** Until the gate opens, or `signal` aborts (then it throws). */
function atGate(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    void gate.then(resolve);
    signal.addEventListener("abort", () => {
      reject(new Error("aborted at the gate"));
    });
  });
}

let releaseGate = (): void => undefined;

/** Children wait at the gate until `release()`. */
export function closeGate(): void {
  remoteLog.gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
}

export function release(): void {
  releaseGate();
  remoteLog.gate = undefined;
}

export function resetRemoteLog(): void {
  remoteLog.readings.length = 0;
  remoteLog.aborted.length = 0;
  remoteLog.waiting = 0;
  release();
}

@Action({
  timeout: hours(1),
  name: "remote-check-action",
  description: "Checks one item and says where",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
  deps: [ExecutionContext, ApplicationContext],
})
export class RemoteCheckAction {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly applicationContext: ApplicationContext,
  ) {}

  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    const { name, outcome } = input.item;
    const context = this.executionContext;
    remoteLog.readings.push({
      item: name,
      instanceId: this.applicationContext.instanceId,
      executionId: context.executionId,
      parentExecutionId: context.parent?.executionId,
      rootExecutionId: context.root.executionId,
      depth: context.depth,
      itemIndex: context.itemIndex,
      parentStep: context.parent?.step.nodeId,
      rootWorkflow: context.root.workflow.name,
      threadId: context.threadId,
      tenantId: context.tenant.tenantId,
    });
    const { gate } = remoteLog;
    if (gate !== undefined) {
      remoteLog.waiting += 1;
      try {
        await atGate(gate, context.signal);
      } catch (error) {
        remoteLog.aborted.push({ item: name, instanceId: this.applicationContext.instanceId });
        throw error;
      }
    }
    if (outcome === "fail") throw new ItemFailedError(`${name} cannot be checked`);
    return { name };
  }
}

@WorkflowStart({
  name: "remote-item-workflow-start",
  description: "One item to check",
  input: ItemDto,
})
export class RemoteItemWorkflowStart {}

@WorkflowFinish({
  name: "remote-item-checked-workflow-finish",
  description: "The item is checked",
  output: ItemResultDto,
})
export class RemoteItemCheckedWorkflowFinish {}

/** The child: one item, one action. */
@Workflow({
  placement: ChildPlacement.AnyWorker,
  name: "remote-item-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RemoteItemWorkflowStart)
      .toAction(RemoteCheckAction)
      .toFinish(RemoteItemCheckedWorkflowFinish),
  ],
})
export class RemoteItemWorkflow {}

@WorkflowStart({
  name: "remote-items-workflow-start",
  description: "The items to check",
  input: listOf(ItemDto),
})
export class RemoteItemsWorkflowStart {}

@Action({
  timeout: hours(1),
  name: "remote-checks-action",
  description: "What was checked",
  effect: "read-only",
  input: { results: listOf(ItemResultDto) },
  output: SummaryDto,
})
export class RemoteChecksAction {
  async execute(input: {
    readonly results: readonly Tracked<ItemResultDto>[];
  }): Promise<SummaryDto> {
    return {
      text: input.results.map((result) => result.name)
        .join(", "),
    };
  }
}

@WorkflowFinish({
  name: "remote-checks-workflow-finish",
  description: "What was checked",
  output: SummaryDto,
})
export class RemoteChecksWorkflowFinish {}

@Action({
  timeout: hours(1),
  name: "remote-checks-failed-action",
  description: "The items were not all checked",
  effect: "read-only",
  input: { items: listOf(ItemDto) },
  output: SummaryDto,
})
export class RemoteChecksFailedAction {
  async execute(input: { readonly items: readonly Tracked<ItemDto>[] }): Promise<SummaryDto> {
    return { text: `failed on one of ${String(input.items.length)}` };
  }
}

@WorkflowFinish({
  name: "remote-checks-failed-workflow-finish",
  description: "The items were not all checked",
  output: SummaryDto,
})
export class RemoteChecksFailedWorkflowFinish {}

/** One child per item on any instance; a failed child is caught by the join. */
@Workflow({
  name: "remote-items-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RemoteItemsWorkflowStart)
      .forEachItem(toWorkflow(RemoteItemWorkflow), { takeFirst: 10, maxConcurrency: 6 })
      .join()
      .onError(
        StepError.Child,
        toAction(RemoteChecksFailedAction)
          .toFinish(RemoteChecksFailedWorkflowFinish),
      )
      .toAction(RemoteChecksAction)
      .toFinish(RemoteChecksWorkflowFinish),
  ],
})
export class RemoteItemsWorkflow {}

@WorkflowStart({
  name: "remote-one-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class RemoteOneWorkflowStart {}

@WorkflowFinish({
  name: "remote-one-checked-workflow-finish",
  description: "The item, checked",
  output: ItemResultDto,
})
export class RemoteOneCheckedWorkflowFinish {}

/** One child on any instance, no handler: its failure fails the execution. */
@Workflow({
  name: "remote-one-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RemoteOneWorkflowStart)
      .toWorkflow(RemoteItemWorkflow)
      .toFinish(RemoteOneCheckedWorkflowFinish),
  ],
})
export class RemoteOneWorkflow {}

/** On the built-in in-memory stores: one instance (or a test's instances) claims its children. */
@Application({
  name: "remote-children-application",
  version: "1.0.0",
  workflows: [RemoteItemsWorkflow, RemoteOneWorkflow],
  budgets: TEST_BUDGETS,
})
export class RemoteChildrenApplication {}
