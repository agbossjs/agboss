import { onAgent, onStart, toAction, toAgent } from "../../../src/flow/builder.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { oneOf } from "../../../src/flow/dto-wrappers.js";
import type { InputOf, OutputOf } from "../../../src/flow/generated-types.js";
import type { ActionHandler } from "../../../src/flow/handlers.js";
import {
  ChangesRequestedDto,
  DraftApprovedDto,
  OfferDraftDto,
  OfferSentDto,
  ShortlistDto,
  UnrelatedDto,
} from "./dtos.js";
import { inline, Ttl } from "../../../src/index.js";
import { seconds, days } from "../../../src/units/index.js";

/** #272 example 2a — a review loop: a node reached from two places has its own path. */

/** A project's own error class the builder tests route by (it stands for any class of a project). */
export class VisitsLimitExceededError extends Error {}

@WorkflowStart({
  name: "offer-workflow-start",
  description: "A shortlist to make an offer from",
  input: ShortlistDto,
})
export class OfferWorkflowStart {}

@Agent({
  name: "draft-agent",
  description: "Drafts the offer",
  prompt: inline("Draft the offer."),
  model: "moonshotai/kimi-k2.6",
  input: {
    shortlist: ShortlistDto,
  },
  output: OfferDraftDto,
})
export class DraftAgent {}

@Agent({
  name: "reviewer-agent",
  description: "Reviews the draft",
  prompt: inline("Review the draft."),
  model: "moonshotai/kimi-k2.6",
  input: {
    draft: OfferDraftDto,
  },
  output: oneOf(ChangesRequestedDto, DraftApprovedDto), // what the changes are about: in the flow (#299)
})
export class ReviewerAgent {}

@Agent({
  name: "editor-agent",
  description: "Rewrites the draft by the review notes",
  prompt: inline("Rewrite the draft."),
  model: "moonshotai/kimi-k2.6",
  input: {
    draft: OfferDraftDto,
    changes: ChangesRequestedDto,
  },
  output: OfferDraftDto,
  executionLimits: { maxVisits: 2 },
})
export class EditorAgent {}

/** Its generated input reports `[input.missing-on-path]`: no path brings an `UnrelatedDto`. */
@Agent({
  name: "broken-agent",
  description: "Reads what no path gives",
  prompt: inline("Read it."),
  model: "moonshotai/kimi-k2.6",
  input: {
    unrelated: UnrelatedDto,
  },
  output: OfferDraftDto,
})
export class BrokenAgent {}

@Action({
  timeout: seconds(30),
  name: "notify-recruiter-action",
  description: "Tells the recruiter the offer failed",
  effect: "read-only",
  input: {
    draft: OfferDraftDto,
  },
})
export class NotifyRecruiterAction implements ActionHandler<NotifyRecruiterAction> {
  async execute(input: InputOf<NotifyRecruiterAction>): Promise<void> {
    await Promise.resolve(input.draft.text);
  }
}

@Action({
  timeout: seconds(30),
  name: "send-offer-action",
  description: "Sends the approved offer",
  effect: "read-only",
  input: {
    draft: OfferDraftDto,
  },
  output: OfferSentDto,
})
export class SendOfferAction implements ActionHandler<SendOfferAction> {
  execute(input: InputOf<SendOfferAction>): Promise<OutputOf<SendOfferAction>> {
    return Promise.resolve({ delivered: input.draft.text.length > 0 });
  }
}

@WorkflowFinish({
  name: "offer-failed-workflow-finish",
  description: "The offer could not be made",
  output: OfferDraftDto,
})
export class OfferFailedWorkflowFinish {}

@WorkflowFinish({
  name: "offer-sent-workflow-finish",
  description: "The offer was sent",
  output: OfferSentDto,
})
export class OfferSentWorkflowFinish {}

export const offerPaths = [
  onStart(OfferWorkflowStart)
    .toAgent(DraftAgent)
    .toAgent(ReviewerAgent),

  onAgent(ReviewerAgent)
    .toOneOf([
      toAgent(EditorAgent)
        .onError(
          VisitsLimitExceededError,
          toAction(NotifyRecruiterAction)
            .toFinish(OfferFailedWorkflowFinish),
        )
        .toAgent(ReviewerAgent),
      toAction(SendOfferAction)
        .toFinish(OfferSentWorkflowFinish),
    ]),
] as const;

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "offer-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: offerPaths,
})
export class OfferWorkflow {}
