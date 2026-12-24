/**
 * The review application as other builds of it are: its channel renamed, or its task asked through a second channel and
 * handed to a lead. On the test's SQLite file, so two builds serve the same pauses, as during a rolling deployment.
 */
import { Application } from "../../../src/application/application.js";
import type { ChannelAsk, ChannelVerifies } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import type { PauseAssignee } from "../../../src/channels/pause-contexts.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import { ChannelSelector } from "../../../src/channels/channel-selector.js";
import type { Class } from "../../../src/components/injection.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, hours, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../flow/fixtures/paths.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import {
  ReviewContactPolicy,
  ReviewDecisionDto,
  ReviewOrderDto,
  ReviewTask,
  ReviewWorkflow,
  world,
} from "./channel-answers.fixture.js";

/** The same task's channel after a deploy renamed it. */
@Channel({
  name: "review-desk-channel",
  description: "A chat card",
  target: ReviewTask,
  ttl: days(1),
})
export class RenamedChannel {
  get verifies(): ChannelVerifies {
    return world.verifies ?? {};
  }

  send(ask: ChannelAsk<ReviewTask>): Promise<ChannelOutcome<ReviewTask>> {
    world.sent.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

/** The build whose channel has another name. */
@Application({
  name: "review-sqlite-application",
  version: "1.0.0",
  workflows: [ReviewWorkflow],
  providers: [RenamedChannel],
  piiPolicies: [ReviewContactPolicy],
  budgets: TEST_BUDGETS,
  storage: sqliteTestStorage({ keyed: false }),
})
export class RenamedChannelApplication {}

/** What the desk's and the lead's channels verify, whom the pauses are for, and what was sent. */
export const desk = {
  sent: [] as { readonly channel: string; readonly pauseId: string; readonly orgId?: string }[],
  assignees: undefined as readonly PauseAssignee[] | undefined,
  leads: undefined as readonly PauseAssignee[] | undefined,
  /** The decision the board gives at once instead of asking. */
  atOnce: undefined as unknown,
  verifies: {} as Partial<Record<"chat" | "board" | "lead", ChannelVerifies>>,
};

export function resetDesk(): void {
  desk.sent.length = 0;
  desk.assignees = undefined;
  desk.leads = undefined;
  desk.atOnce = undefined;
  desk.verifies = {};
}

const sent = (channel: string, ask: ChannelAsk<unknown>) => {
  const orgId = ask.assigneeOrgId === undefined ? {} : { orgId: ask.assigneeOrgId };
  desk.sent.push({ channel, pauseId: ask.pauseId, ...orgId });
  return ChannelOutcome.awaitReply();
};

const declared = {
  input: ReviewOrderDto,
  output: ReviewDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
} as const;

@ExternalTask({ name: "lead-external-task", description: "The lead decides", ...declared })
export class LeadTask {
  assign(): readonly PauseAssignee[] | undefined {
    return desk.leads;
  }
}

@ExternalTask({
  name: "desk-external-task",
  description: "The desk decides",
  escalatesTo: [LeadTask],
  ...declared,
})
export class DeskTask {
  assign(): readonly PauseAssignee[] | undefined {
    return desk.assignees;
  }
}

@Channel({ name: "chat-channel", description: "A chat", target: DeskTask, ttl: days(1) })
export class ChatChannel {
  get verifies(): ChannelVerifies {
    return desk.verifies.chat ?? {};
  }
  send(ask: ChannelAsk<DeskTask>): Promise<ChannelOutcome<DeskTask>> {
    return Promise.resolve(sent("chat", ask));
  }
}

@Channel({ name: "board-channel", description: "A board", target: DeskTask, ttl: days(1) })
export class BoardChannel {
  get verifies(): ChannelVerifies {
    return desk.verifies.board ?? {};
  }
  send(ask: ChannelAsk<DeskTask>): Promise<ChannelOutcome<DeskTask>> {
    const asked = sent("board", ask);
    if (desk.atOnce === undefined) return Promise.resolve(asked);
    return Promise.resolve(ChannelOutcome.decided(desk.atOnce as never));
  }
}

@ChannelSelector({
  name: "desk-selector",
  description: "The chat first",
  target: DeskTask,
  timeout: seconds(5),
})
export class DeskSelector {
  selectChannel(): Class {
    return ChatChannel;
  }
}

@Channel({ name: "lead-channel", description: "The lead's chat", target: LeadTask, ttl: days(1) })
export class LeadChannel {
  get verifies(): ChannelVerifies {
    return desk.verifies.lead ?? {};
  }
  send(ask: ChannelAsk<LeadTask>): Promise<ChannelOutcome<LeadTask>> {
    return Promise.resolve(sent("lead", ask));
  }
}

@WorkflowStart({ name: "desk-workflow-start", description: "An order", input: ReviewOrderDto })
export class DeskStart {}

@WorkflowFinish({
  name: "desk-workflow-finish",
  description: "Decided",
  output: ReviewDecisionDto,
})
export class DeskFinish {}

@Workflow({
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [onStart(DeskStart).toExternalTask(DeskTask).toFinish(DeskFinish)],
})
export class DeskWorkflow {}

@Application({
  name: "desk-application",
  version: "1.0.0",
  workflows: [DeskWorkflow],
  providers: [ChatChannel, BoardChannel, LeadChannel, DeskSelector],
  budgets: TEST_BUDGETS,
})
export class DeskApplication {}

/** The desk beside the review application: another application on the same SQLite file. */
@Application({
  name: "desk-sqlite-application",
  version: "1.0.0",
  workflows: [DeskWorkflow],
  providers: [ChatChannel, BoardChannel, LeadChannel, DeskSelector],
  budgets: TEST_BUDGETS,
  storage: sqliteTestStorage({ keyed: false }),
})
export class DeskSqliteApplication {}
