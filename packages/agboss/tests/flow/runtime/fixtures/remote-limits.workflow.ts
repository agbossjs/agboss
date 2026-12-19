import {
  Action,
  Agent,
  ChildPlacement,
  listOf,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
  inline,
  Ttl,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";
import { onStart, toWorkflow } from "../../../helpers/flow.js";
import { ItemDto, ItemResultDto, SummaryDto } from "./fan-out.workflow.js";
import {
  RemoteChecksWorkflowFinish,
  RemoteItemWorkflow,
  remoteLog,
  RemoteChecksAction,
} from "./remote-children.workflow.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { seconds, days } from "../../../../src/units/index.js";

/**
 * #333 PR 3 — the limits of a tree whose children run on any instance: `remote-capped-workflow`
 * launches six children on any instance under `executionLimits: { maxConcurrency: 2 }` (its tree's slots shared
 * by the instances); `remote-spend-workflow` launches one child on any instance whose agent spends
 * (its spend written to the tree's counters where it runs, counted once).
 */

@WorkflowStart({
  name: "remote-capped-workflow-start",
  description: "The items to check, two at a time",
  input: listOf(ItemDto),
})
export class RemoteCappedWorkflowStart {}

/** Six children on any instance; at most two of the tree's executions work at once. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "remote-capped-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RemoteCappedWorkflowStart)
      .forEachItem(toWorkflow(RemoteItemWorkflow), { takeFirst: 10, maxConcurrency: 6 })
      .join()
      .toAction(RemoteChecksAction)
      .toFinish(RemoteChecksWorkflowFinish),
  ],
  executionLimits: { maxConcurrency: 2 },
})
export class RemoteCappedWorkflow {}

@Agent({
  name: "remote-spender-agent",
  description: "Checks one item, at a cost",
  prompt: inline("Check the item."),
  model: "moonshotai/kimi-k2.6",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class RemoteSpenderAgent {}

/** Holds the child after its agent's step until the gate opens (a test reads the ledger then). */
@Action({
  timeout: seconds(30),
  name: "remote-hold-action",
  description: "Waits at the gate, then sums up the item",
  effect: "read-only",
  input: { result: ItemResultDto },
  output: SummaryDto,
})
export class RemoteHoldAction {
  async execute(input: { readonly result: Tracked<ItemResultDto> }): Promise<SummaryDto> {
    const { gate } = remoteLog;
    if (gate !== undefined) {
      remoteLog.waiting += 1;
      await gate;
    }
    return { text: input.result.name };
  }
}

@WorkflowStart({
  name: "remote-spender-workflow-start",
  description: "One item to check at a cost",
  input: ItemDto,
})
export class RemoteSpenderWorkflowStart {}

@WorkflowFinish({
  name: "remote-spent-workflow-finish",
  description: "The item, checked at a cost",
  output: SummaryDto,
})
export class RemoteSpentWorkflowFinish {}

/** The child: an agent that spends, then a step that may wait. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  placement: ChildPlacement.AnyWorker,
  name: "remote-spender-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RemoteSpenderWorkflowStart)
      .toAgent(RemoteSpenderAgent)
      .toAction(RemoteHoldAction)
      .toFinish(RemoteSpentWorkflowFinish),
  ],
})
export class RemoteSpenderWorkflow {}

@WorkflowStart({
  name: "remote-spend-workflow-start",
  description: "One item, checked on any instance",
  input: ItemDto,
})
export class RemoteSpendWorkflowStart {}

@WorkflowFinish({
  name: "remote-spend-checked-workflow-finish",
  description: "The item, checked on any instance",
  output: SummaryDto,
})
export class RemoteSpendCheckedWorkflowFinish {}

/** One child on any instance that spends. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "remote-spend-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RemoteSpendWorkflowStart)
      .toWorkflow(RemoteSpenderWorkflow)
      .toFinish(RemoteSpendCheckedWorkflowFinish),
  ],
})
export class RemoteSpendWorkflow {}

/** On the built-in in-memory stores: the test's instances share the queue and the slots. */
@Application({
  name: "remote-limits-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [RemoteCappedWorkflow, RemoteSpendWorkflow],
  budgets: TEST_BUDGETS,
})
export class RemoteLimitsApplication {}
