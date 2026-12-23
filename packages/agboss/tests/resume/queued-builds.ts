import { Text } from "../../src/dto/index.js";
import {
  Action,
  ApplicationContext,
  ChildPlacement,
  StepError,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
  type Tracked,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import { seconds, type Milliseconds, days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toFinish } from "../helpers/flow.js";
import {
  SharedCheckpointSaver,
  SharedExecutionRecordRepository,
  SharedPausedExecutionRepository,
} from "../helpers/shared-infrastructure.js";

/**
 * Builds of one application whose root workflow launches a child that no instance but another one runs (#1465 part 2): an
 * `OtherWorker` child is claimed by an instance other than the one that queued it, so which of two builds of a deployment
 * claims it is the whole question. Each option is one change a deployment may make; `ranOn` says which instance ran the child.
 */
export interface QueuedOptions {
  /** The root workflow's version: another build (another `buildId`, a higher rank) of the same snapshot. */
  readonly version?: string;
  /** The child workflow under another name: the new build has no such child, so it cannot continue one queued by the old. */
  readonly renamedChild?: boolean;
  /** How long a queued child waits for a claim before its parent's step fails. */
  readonly claimTimeout?: Milliseconds;
}

/** The instances that ran a child's step, across every build of a test. */
export const queuedLog = { ranOn: [] as string[] };

class ItemDto {
  @Text({ prompt: "the item's name" })
  name!: string;
}

class ItemResultDto {
  @Text({ prompt: "the item done" })
  name!: string;
}

/** What a test starts a build by and finishes it with. */
export interface QueuedBuild {
  readonly app: Class;
  readonly Start: Class;
  readonly Done: Class;
  readonly Unavailable: Class;
}

const DURABLE = [
  SharedCheckpointSaver,
  SharedPausedExecutionRepository,
  SharedExecutionRecordRepository,
];

export function buildQueued(options: QueuedOptions = {}): QueuedBuild {
  const childName =
    options.renamedChild === true ? "queued-renamed-workflow" : "queued-item-workflow";

  @Action({
    timeout: seconds(30),
    name: "queued-action",
    description: "Logs where it ran",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { item: ItemDto },
    output: ItemResultDto,
    deps: [ApplicationContext],
  })
  class QueuedAction {
    constructor(private readonly application: ApplicationContext) {}

    execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
      queuedLog.ranOn.push(this.application.instanceId);
      return Promise.resolve({ name: input.item.name });
    }
  }

  @WorkflowStart({ name: "queued-item-workflow-start", description: "One item", input: ItemDto })
  class ItemStart {}

  @WorkflowFinish({
    name: "queued-item-workflow-finish",
    description: "The item",
    output: ItemResultDto,
  })
  class ItemFinish {}

  @Workflow({
    name: childName,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    placement: ChildPlacement.OtherWorker,
    flow: [onStart(ItemStart).toAction(QueuedAction).toFinish(ItemFinish)],
  })
  class ItemWorkflow {}

  @WorkflowStart({ name: "queued-root-workflow-start", description: "One item", input: ItemDto })
  class RootStart {}

  @WorkflowFinish({
    name: "queued-unavailable-workflow-finish",
    description: "No other worker took the child",
    output: ItemDto,
  })
  class UnavailableFinish {}

  @Workflow({
    name: "queued-root-workflow",
    version: options.version ?? "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(RootStart)
        .toWorkflow(ItemWorkflow)
        .onError(StepError, toFinish(UnavailableFinish))
        .toFinish(ItemFinish),
    ],
  })
  class RootWorkflow {}

  @Application({
    name: "queued-application",
    version: "1.0.0",
    workflows: [RootWorkflow],
    executionLimits: { childClaimTimeout: options.claimTimeout ?? seconds(2) },
    budgets: TEST_BUDGETS,
    providers: DURABLE,
  })
  class QueuedApplication {}

  return {
    app: QueuedApplication,
    Start: RootStart,
    Done: ItemFinish,
    Unavailable: UnavailableFinish,
  };
}
