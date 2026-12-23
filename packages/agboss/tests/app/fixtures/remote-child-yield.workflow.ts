import { Text } from "../../../src/dto/index.js";
import {
  Action,
  Agent,
  Channel,
  ChannelOutcome,
  ChildPlacement,
  ExecutionContext,
  Observer,
  listOf,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ChannelAsk,
  type ExecutionEndEvent,
  type ExecutionStartEvent,
  type Tracked,
  inline,
  ToolApproval,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toWorkflow } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  ItemDto,
  ItemResultDto,
  SummaryWorkflowFinish,
  SummaryAction,
} from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { days, seconds, hours } from "../../../src/units/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/**
 * #516 — a parent waiting for its `ChildPlacement.AnyWorker` children while another instance's
 * recovery sweep looks for `running` roots. A child's gated step holds every item named `gate…`
 * until the test opens the gate; a review child asks for a confirmation of every item named
 * `ask…` through a channel that records the pause's id; an item whose `outcome` is `fail` fails its
 * child once past the gate (#520). What ran where, and every execution's
 * start and end, are kept for the test.
 */

/** One run of the gated step: the item and the instance it ran on. */
export interface GatedRun {
  readonly name: string;
  readonly instanceId: string;
}

/** What the components and the observer saw, in order (reset with `resetYield`). */
export const yieldSeen = {
  runs: [] as GatedRun[],
  pauseIds: [] as string[],
  starts: [] as string[],
  ends: [] as string[],
};

/** The gate the `gate…` items wait at, opened by the test. */
const gate = { opened: Promise.resolve(), open: (): void => undefined };

export function closeGate(): void {
  gate.opened = new Promise((resolve) => {
    gate.open = resolve;
  });
}

export function openGate(): void {
  gate.open();
}

export function resetYield(): void {
  announceHold.until = Promise.resolve();
  announceHold.entered = 0;
  yieldSeen.runs.length = 0;
  yieldSeen.pauseIds.length = 0;
  yieldSeen.starts.length = 0;
  yieldSeen.ends.length = 0;
  closeGate();
}

/** Rejects when `signal` aborts: the step stops (its signal's reason as the cause). */
const abortOf = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(new Error("stopped", { cause: signal.reason }));
      },
      { once: true },
    );
  });

/** Records the run of `name` on the step's instance; a `gate…` item waits at the gate. */
async function passGate(executionContext: ExecutionContext, name: string): Promise<void> {
  const { instanceId } = executionContext.tenant.application;
  yieldSeen.runs.push({ name, instanceId });
  if (name.startsWith("gate")) await Promise.race([gate.opened, abortOf(executionContext.signal)]);
}

@Action({
  timeout: hours(1),
  name: "gated-item-action",
  description: "Processes one item; a gate item waits until the test opens the gate",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
  deps: [ExecutionContext],
})
export class GatedItemAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    const { name, outcome } = input.item;
    await passGate(this.executionContext, name);
    // #520: an item to fail fails its child once past the gate
    if (outcome === "fail") throw new Error(`item ${name} failed`);
    // #596: a `…-flaky` item fails its first run only, as a dependency that recovers
    if (name.endsWith("-flaky") && yieldSeen.runs.filter((run) => run.name === name).length === 1)
      throw new Error(`item ${name} failed once`);
    return { name };
  }
}

@Action({
  timeout: hours(1),
  name: "gated-result-action",
  description: "Passes a reviewed item on; a gate item waits until the test opens the gate",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { result: ItemResultDto },
  output: ItemResultDto,
  deps: [ExecutionContext],
})
export class GatedResultAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(input: { readonly result: Tracked<ItemResultDto> }): Promise<ItemResultDto> {
    const { name } = input.result;
    await passGate(this.executionContext, name);
    return { name };
  }
}

/** A channel the confirmation names as is: records the pause's id and waits for the answer. */
/** What RecordingChannel asks for: the approval of the tools that name it. */
@ToolApproval({
  name: "recording-tool-approval",
  description: "Approval of the tools asked through RecordingChannel",
  respondent: PauseRespondent.Owner,
  timeout: days(365),
})
export class RecordingToolApproval {}

@Channel({ name: "recording-channel", target: RecordingToolApproval, ttl: days(1) })
export class RecordingChannel {
  send(ask: ChannelAsk<RecordingToolApproval>): Promise<ChannelOutcome<RecordingToolApproval>> {
    yieldSeen.pauseIds.push(ask.pauseId);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

export class ItemConfirmDto {
  @Text({ prompt: "the item to confirm" })
  name!: string;
}

@Tool({
  name: "confirm-item-tool",
  description: "Confirms an item",
  effect: "read-only",
  approval: RecordingToolApproval,
  input: ItemConfirmDto,
  output: ItemConfirmDto,
})
export class ConfirmItemTool {
  execute(input: ItemConfirmDto): Promise<ItemConfirmDto> {
    return Promise.resolve(input);
  }
}

@Agent({
  name: "yield-reviewer-agent",
  description: "Reviews one item, confirming it first when asked to",
  prompt: inline("Review the item."),
  model: "moonshotai/kimi-k2.6",
  tools: [ConfirmItemTool],
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class YieldReviewerAgent {}

@WorkflowStart({
  name: "yield-check-workflow-start",
  description: "One item checked by a child on any instance",
  input: ItemDto,
})
export class YieldCheckWorkflowStart {}

@WorkflowFinish({
  name: "yield-checked-workflow-finish",
  description: "The item, checked",
  output: ItemResultDto,
})
export class YieldCheckedWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "yield-check-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(YieldCheckWorkflowStart)
      .toAction(GatedItemAction)
      .toFinish(YieldCheckedWorkflowFinish),
  ],
})
export class YieldCheckWorkflow {}

@WorkflowStart({
  name: "yield-review-workflow-start",
  description: "One item reviewed by a child on any instance",
  input: ItemDto,
})
export class YieldReviewWorkflowStart {}

@WorkflowFinish({
  name: "yield-reviewed-workflow-finish",
  description: "The item, reviewed",
  output: ItemResultDto,
})
export class YieldReviewedWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  placement: ChildPlacement.AnyWorker,
  name: "yield-review-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(YieldReviewWorkflowStart)
      .toAgent(YieldReviewerAgent)
      .toAction(GatedResultAction)
      .toFinish(YieldReviewedWorkflowFinish),
  ],
})
export class YieldReviewWorkflow {}

@WorkflowStart({
  name: "yield-one-workflow-start",
  description: "One item, checked by one child on any instance",
  input: ItemDto,
})
export class YieldOneWorkflowStart {}

@WorkflowFinish({
  name: "yield-one-workflow-finish",
  description: "The item the child checked",
  output: ItemResultDto,
})
export class YieldOneWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "yield-one-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(YieldOneWorkflowStart)
      .toWorkflow(YieldCheckWorkflow)
      .toFinish(YieldOneWorkflowFinish),
  ],
})
export class YieldOneWorkflow {}

@WorkflowStart({
  name: "yield-reviews-workflow-start",
  description: "Items, each reviewed by a child on any instance",
  input: listOf(ItemDto),
})
export class YieldReviewsWorkflowStart {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "yield-reviews-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(YieldReviewsWorkflowStart)
      .forEachItem(toWorkflow(YieldReviewWorkflow), { takeFirst: 5, maxConcurrency: 2 })
      .join()
      .toAction(SummaryAction)
      .toFinish(SummaryWorkflowFinish),
  ],
})
export class YieldReviewsWorkflow {}

/** #917: holds the announcement of every child's end until `release()` (open by default). */
export const announceHold = {
  until: Promise.resolve(),
  entered: 0,
  hold(): () => void {
    let release = (): void => undefined;
    this.until = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  },
};

/** Every execution's start and end, by workflow name and execution id. */
@Observer()
export class YieldLog {
  onExecutionStart(event: ExecutionStartEvent): void {
    yieldSeen.starts.push(`${event.workflow.name} ${event.executionId}`);
  }

  async onExecutionEnd(event: ExecutionEndEvent): Promise<void> {
    // #917: a child's announcement held by the test; its end is recorded once let through
    if (event.parentExecutionId !== undefined) {
      announceHold.entered += 1;
      await announceHold.until;
    }
    yieldSeen.ends.push(`${event.workflow.name} ${event.executionId}`);
  }
}

@Application({
  name: "remote-child-yield-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [YieldOneWorkflow, YieldReviewsWorkflow],
  observers: [YieldLog],
  channels: [RecordingChannel],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
})
export class RemoteChildYieldApplication {}
