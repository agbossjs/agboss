/**
 * #643: a hand-set `maxSteps` below the worst case of a loop every cycle of which `maxVisits`
 * bounds is `[limits.max-steps-below-worst-case]` — the run would fail with
 * `LimitError.Steps` before the loop's `.onError(LimitError.Visits, …)` ends it.
 */
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { describe, expect, it } from "vitest";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { boundedStepsFrom } from "../../../src/flow/analyse/strongly-connected.js";
import { walkFlow } from "../../../src/flow/analyse/walk.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { oneOf } from "../../../src/flow/dto-wrappers.js";
import { ChangesRequestedDto, DraftApprovedDto, OfferDraftDto } from "../fixtures/dtos.js";
import {
  DraftAgent,
  NotifyRecruiterAction,
  OfferFailedWorkflowFinish,
  OfferSentWorkflowFinish,
  OfferWorkflowStart,
  SendOfferAction,
  offerPaths,
} from "../fixtures/offer.fixture.js";
import { onAgent, onStart, toAction, toAgent } from "../fixtures/paths.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { inline, Ttl } from "../../../src/index.js";
import { days } from "../../../src/units/index.js";

const OFFER_START = "offer-workflow-start" as ComponentName;

/** The credit review of agboss-examples 09: an officer (maxVisits 4) and an editor (maxVisits 3). */
@Agent({
  name: "officer-agent",
  description: "Reviews the draft",
  prompt: inline("Review the draft."),
  model: "moonshotai/kimi-k2.6",
  input: { draft: OfferDraftDto },
  output: oneOf(ChangesRequestedDto, DraftApprovedDto),
  executionLimits: { maxVisits: 4 },
})
class OfficerAgent {}

@Agent({
  name: "rewriter-agent",
  description: "Rewrites the draft by the officer's notes",
  prompt: inline("Rewrite the draft."),
  model: "moonshotai/kimi-k2.6",
  input: { draft: OfferDraftDto, changes: ChangesRequestedDto },
  output: OfferDraftDto,
  executionLimits: { maxVisits: 3 },
})
class RewriterAgent {}

const reviewPaths = (handled = LimitError.Visits as abstract new (...args: never[]) => Error) => [
  onStart(OfferWorkflowStart).toAgent(DraftAgent).toAgent(OfficerAgent),
  onAgent(OfficerAgent).toOneOf([
    toAgent(RewriterAgent)
      .onError(handled, toAction(NotifyRecruiterAction).toFinish(OfferFailedWorkflowFinish))
      .toAgent(OfficerAgent),
    toAction(SendOfferAction).toFinish(OfferSentWorkflowFinish),
  ]),
];

function reviewWith(maxSteps: number, handled?: abstract new (...args: never[]) => Error) {
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: "review-steps-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    executionLimits: { maxSteps },
    flow: reviewPaths(handled),
  })
  class ReviewStepsWorkflow {}
  return ReviewStepsWorkflow;
}

function offerWith(maxSteps: number) {
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: "offer-steps-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    executionLimits: { maxSteps },
    flow: offerPaths,
  })
  class OfferStepsWorkflow {}
  return OfferStepsWorkflow;
}

const warningsOf = (workflow: abstract new () => unknown) =>
  checkWorkflow(workflow).errors.filter(
    (found) => found.code === "limits.max-steps-below-worst-case",
  );

describe("#643 AC1: a maxSteps below the bounded worst case of a loop is an error (S5, #1455)", () => {
  it("AC1: officer 4 + rewriter 3 + draft 1 + send 1 = 9 steps; maxSteps 7 names the loop", () => {
    expect(warningsOf(reviewWith(7)).map((found) => found.message)).toEqual([
      "review-steps-workflow: the worst case from offer-workflow-start takes 9 steps — through " +
        "officer-agent (maxVisits 4), rewriter-agent (maxVisits 3), but maxSteps is 7: a run that long " +
        "fails with LimitError.Steps before its maxVisits ends it — set maxSteps: 9",
    ]);
    expect(checkWorkflow(reviewWith(7)).warnings).toEqual([]);
  });

  it("AC1: an unbounded node between the bounded visits counts once per bounded visit and once more", () => {
    // reviewer (no maxVisits) ↔ editor (maxVisits 2): draft 1 + editor 2 + reviewer 3 + send 1 = 7
    expect(warningsOf(offerWith(5)).map((found) => found.message)).toEqual([
      expect.stringContaining(
        "takes 7 steps — through editor-agent (maxVisits 2), but maxSteps is 5",
      ),
    ]);
  });

  it("AC1: it is an error of the language, no warning a policy has to promote (#1455)", () => {
    const { errors, warnings } = checkWorkflow(reviewWith(7));

    expect(errors.map((found) => found.code)).toEqual(["limits.max-steps-below-worst-case"]);
    expect(warnings).toEqual([]);
  });
});

describe("#643 AC2: what is not warned", () => {
  it("AC2: maxSteps at the worst case is clean", () => {
    expect(warningsOf(reviewWith(9))).toEqual([]);
    expect(warningsOf(offerWith(7))).toEqual([]);
  });

  it("AC2: a flow that takes the steps limit itself means a smaller maxSteps", () => {
    expect(warningsOf(reviewWith(7, LimitError.Steps))).toEqual([]);
  });

  it("AC2: without a hand-set maxSteps nothing new is checked", () => {
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: "review-default-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: reviewPaths(),
    })
    class ReviewDefaultWorkflow {}
    expect(warningsOf(ReviewDefaultWorkflow)).toEqual([]);
  });

  it("AC2: the bound is exact for the walk of 09's loop and for a flow without a cycle", () => {
    const walked = walkFlow(reviewPaths());
    expect(boundedStepsFrom(walked.graph, OFFER_START)?.most).toBe(9);
    const straight = walkFlow([
      onStart(OfferWorkflowStart).toAgent(DraftAgent).toFinish(OfferFailedWorkflowFinish),
    ]);
    expect(boundedStepsFrom(straight.graph, OFFER_START)).toEqual({
      most: 1,
      loops: [],
    });
  });
});
