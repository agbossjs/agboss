/**
 * An order a delegate reviews through a chat channel, on the in-memory and on the SQLite stores. The channel's card has
 * the reference a test says; the task's `assign` and the application's phone masking are what the tests are about.
 */
import { Application } from "../../../src/application/application.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import type { ChannelAsk, ChannelVerifies } from "../../../src/channels/channel-handler.js";
import type { PauseAssignee } from "../../../src/channels/pause-contexts.js";
import type { ChannelPauseReassignedEvent } from "../../../src/pause/notice-events.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import { Bool, Text } from "../../../src/dto/index.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { PiiGroup, PiiPolicy, TenantContext } from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, hours, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { RecordingLogger, resetLogged } from "../../helpers/log.js";
import { onStart } from "../../flow/fixtures/paths.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** What the channel sent and what the workflow shipped; the script of the next card. Reset per test. */
export const world = {
  sent: [] as ChannelAsk<ReviewTask>[],
  shipped: [] as string[],
  externalRef: undefined as string | undefined,
  assignees: undefined as readonly PauseAssignee[] | undefined,
  verifies: undefined as ChannelVerifies | undefined,
  reassigned: [] as ChannelPauseReassignedEvent<ReviewTask>[],
  /** The decision the channel gives at once instead of asking. */
  atOnce: undefined as unknown,
};

export function resetWorld(): void {
  resetLogged();
  world.sent.length = 0;
  world.shipped.length = 0;
  world.externalRef = undefined;
  world.assignees = undefined;
  world.verifies = undefined;
  world.reassigned.length = 0;
  world.atOnce = undefined;
}

export class ReviewOrderDto {
  @Text({ prompt: "the order" })
  orderId!: string;
}

export class ReviewDecisionDto {
  @Bool({ prompt: "whether the order ships" })
  approved!: boolean;

  @Text({ prompt: "what has to hold for it", optional: true })
  condition?: string;
}

export class ReviewDoneDto {
  @Text({ prompt: "what was decided" })
  status!: string;
}

@WorkflowStart({ name: "review-workflow-start", description: "An order", input: ReviewOrderDto })
export class ReviewStart {}

@WorkflowFinish({ name: "review-workflow-finish", description: "Decided", output: ReviewDoneDto })
export class ReviewFinish {}

/** No `permitAnswer`: who may answer is the framework's own rule. */
@ExternalTask({
  name: "review-external-task",
  description: "Reviews the order",
  input: ReviewOrderDto,
  output: ReviewDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class ReviewTask {
  assign(): readonly PauseAssignee[] | undefined {
    return world.assignees;
  }
}

@Channel({ name: "review-channel", description: "A chat card", target: ReviewTask, ttl: days(1) })
export class ReviewChannel {
  /** What the test says the transport verifies. */
  get verifies(): ChannelVerifies {
    return world.verifies ?? {};
  }

  onPauseReassigned(event: ChannelPauseReassignedEvent<ReviewTask>): Promise<void> {
    world.reassigned.push(event);
    return Promise.resolve();
  }

  send(ask: ChannelAsk<ReviewTask>): Promise<ChannelOutcome<ReviewTask>> {
    world.sent.push(ask);
    const { externalRef, atOnce } = world;
    if (atOnce !== undefined) return Promise.resolve(ChannelOutcome.decided(atOnce as never));
    return Promise.resolve(
      ChannelOutcome.awaitReply(externalRef === undefined ? {} : { externalRef }),
    );
  }
}

@Action({
  timeout: seconds(30),
  name: "review-ship-action",
  description: "Ships the order",
  effect: "read-only",
  input: { order: ReviewOrderDto, decision: ReviewDecisionDto },
  output: ReviewDoneDto,
})
export class ReviewShipAction {
  execute(input: { order: ReviewOrderDto; decision: ReviewDecisionDto }): ReviewDoneDto {
    world.shipped.push(input.order.orderId);
    return { status: input.decision.approved ? "shipped" : "kept" };
  }
}

@Workflow({
  name: "review-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [
    onStart(ReviewStart)
      .toExternalTask(ReviewTask)
      .toAction(ReviewShipAction)
      .toFinish(ReviewFinish),
  ],
})
export class ReviewWorkflow {}

/** A chat or message id reads as a phone number to this policy. */
@PiiPolicy({
  name: "review-contact-pii-policy",
  description: "Hides phones and emails",
  rules: [PiiGroup.Contact.mask()],
})
export class ReviewContactPolicy {}

const declared = {
  version: "1.0.0",
  workflows: [ReviewWorkflow],
  providers: [ReviewChannel, RecordingLogger],
  piiPolicies: [ReviewContactPolicy],
  budgets: TEST_BUDGETS,
};

@Application({ name: "review-memory-application", ...declared })
export class ReviewMemoryApplication {}

@Application({
  name: "review-sqlite-application",
  ...declared,
  storage: sqliteTestStorage({ keyed: false }),
})
export class ReviewSqliteApplication {}

export class ReviewTenantContext extends TenantContext {}

/** The same application for many tenants. */
@Application({
  name: "review-tenanted-application",
  ...declared,
  tenantContext: ReviewTenantContext,
})
export class ReviewTenantedApplication {}

/** The same application on both stores. */
export const STORES = [
  { store: "in-memory", application: ReviewMemoryApplication },
  { store: "SQLite", application: ReviewSqliteApplication },
] as const;
