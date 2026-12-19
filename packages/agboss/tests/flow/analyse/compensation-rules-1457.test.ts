import { describe, expect, it } from "vitest";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { walkFlow } from "../../../src/flow/analyse/walk.js";
import {
  actionDeclarationOf,
  componentLabel,
  undoableActionsOf,
  undoOf,
} from "../../../src/flow/analyse/compensation.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow, type WorkflowOptions } from "../../../src/flow/decorators/workflow.js";
import { historyOf, optional } from "../../../src/flow/dto-wrappers.js";
import { inline, Ttl } from "../../../src/index.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { seconds, days } from "../../../src/units/index.js";
import {
  BookingDto,
  BookTripAction,
  CancelBookingAction,
  ChargeAction,
  ConfirmTripAction,
  NotifyAgencyAction,
  TripBookedWorkflowFinish,
  PaymentDto,
  RefundAction,
  TripLetterAgent,
  TripNotBookedWorkflowFinish,
  TripRequestDto,
  TripWorkflowStart,
} from "../fixtures/compensation-parts.js";
import { OfferDraftDto, ShortlistDto } from "../fixtures/dtos.js";
import { ResearchDto } from "../fixtures/review-dtos.js";
import { onStart, toAction, toFinish } from "../fixtures/paths.js";

/**
 * #1457 (shard `flow-compensation`): what the compensation rules read of an undo's input (an optional field, a history,
 * the scope right after the action and not after its failure), the undo of a class and the label of one.
 */

type Flow = WorkflowOptions["flow"];

const undo = {
  timeout: seconds(30),
  description: "x",
  effect: "idempotent",
  deps: [FencedEffectRepository],
} as const;

const doing = {
  timeout: seconds(30),
  description: "x",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
} as const;

@Action({
  ...undo,
  name: "optional-undo-action",
  input: { booking: BookingDto, payment: optional(PaymentDto) },
})
class OptionalUndoAction {
  async execute(): Promise<void> {
    await Promise.resolve();
  }
}

@Action({ ...undo, name: "history-undo-action", input: { drafts: historyOf(OfferDraftDto) } })
class HistoryUndoAction extends OptionalUndoAction {}

@Action({ ...undo, name: "plain-undo-action", input: { draft: OfferDraftDto } })
class PlainUndoAction extends OptionalUndoAction {}

@Action({
  ...doing,
  name: "optional-input-action",
  input: { request: TripRequestDto },
  output: BookingDto,
  compensateWith: OptionalUndoAction,
})
class OptionalInputAction extends OptionalUndoAction {}

@Agent({
  name: "shortlist-research-agent",
  description: "x",
  prompt: inline("Research."),
  model: "moonshotai/kimi-k2.6",
  input: { request: TripRequestDto },
  output: ResearchDto,
})
class ShortlistResearchAgent {}

@Agent({
  name: "research-offer-agent",
  description: "x",
  prompt: inline("Draft."),
  model: "moonshotai/kimi-k2.6",
  input: { research: ResearchDto },
  output: OfferDraftDto,
})
class ResearchOfferAgent {}

@Agent({
  name: "research-again-draft-agent",
  description: "x",
  prompt: inline("Again."),
  model: "moonshotai/kimi-k2.6",
  input: { request: TripRequestDto },
  output: ResearchDto,
})
class ResearchAgainDraftAgent {}

@Action({
  ...doing,
  name: "history-input-action",
  input: { request: TripRequestDto },
  compensateWith: HistoryUndoAction,
})
class HistoryInputAction extends OptionalUndoAction {}

@Action({
  ...doing,
  name: "plain-input-action",
  input: { request: TripRequestDto },
  compensateWith: PlainUndoAction,
})
class PlainInputAction extends OptionalUndoAction {}

@Action({
  ...doing,
  name: "no-compensation-action",
  input: { request: TripRequestDto },
  output: BookingDto,
})
class NoCompensationAction extends OptionalUndoAction {}

/** A model is no undo: an `@Agent` as `compensateWith`. */
@Action({
  ...doing,
  name: "agent-undo-action",
  input: { request: TripRequestDto },
  compensateWith: TripLetterAgent as never,
})
class AgentUndoAction extends OptionalUndoAction {}

@Action({
  ...undo,
  name: "chained-undo-action",
  input: { request: TripRequestDto },
  compensateWith: OptionalUndoAction,
})
class ChainedUndoAction extends OptionalUndoAction {}

@Action({
  ...doing,
  name: "chained-input-action",
  input: { request: TripRequestDto },
  compensateWith: ChainedUndoAction,
})
class ChainedInputAction extends OptionalUndoAction {}

@Action({
  ...doing,
  name: "hold-seat-action",
  input: { request: TripRequestDto },
  compensateWith: NotifyAgencyAction,
})
class HoldSeatAction extends OptionalUndoAction {}

let count = 0;
function inputViolations(flow: Flow) {
  count += 1;
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: `undo-input-${String(count)}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow,
  })
  class UndoInputWorkflow {}
  return checkWorkflow(UndoInputWorkflow)
    .errors.filter(
      ({ code }) =>
        code === "action.invalid-compensator-input" || code === "action.compensator-not-an-action",
    )
    .map(({ code, nodes }) => ({ code, nodes }));
}

describe("#1457 the undo's input is read right after the action", () => {
  it("an optional field of the undo that no path brings is no violation", () => {
    const flow: Flow = [
      onStart(TripWorkflowStart)
        .toAction(OptionalInputAction)
        .toFinish(TripNotBookedWorkflowFinish),
    ];

    expect(inputViolations(flow)).toEqual([]);
  });

  it("a history field needs a current value: an outdated one is none; a plain field does not", () => {
    const stale = onStart(TripWorkflowStart)
      .toAgent(ShortlistResearchAgent)
      .toAgent(ResearchOfferAgent)
      .toAgent(ResearchAgainDraftAgent);

    expect(
      inputViolations([stale.toAction(HistoryInputAction).toFinish(TripNotBookedWorkflowFinish)]),
    ).toEqual([
      {
        code: "action.invalid-compensator-input",
        nodes: ["history-input-action", "history-undo-action"],
      },
    ]);
    expect(
      inputViolations([stale.toAction(PlainInputAction).toFinish(TripNotBookedWorkflowFinish)]),
    ).toEqual([]);
  });

  it("a history field with a current value is read", () => {
    const current = onStart(TripWorkflowStart)
      .toAgent(ShortlistResearchAgent)
      .toAgent(ResearchOfferAgent);

    expect(
      inputViolations([current.toAction(HistoryInputAction).toFinish(TripNotBookedWorkflowFinish)]),
    ).toEqual([]);
  });

  it("the failure of the action leaves no output, and that is no scope the undo reads", () => {
    const flow: Flow = [
      onStart(TripWorkflowStart)
        .toAction(BookTripAction)
        .toAction(ChargeAction)
        .onError(StepError, toAction(RefundAction).toFinish(TripNotBookedWorkflowFinish))
        .toAction(ConfirmTripAction)
        .toFinish(TripNotBookedWorkflowFinish),
    ];

    expect(inputViolations(flow)).toEqual([]);
  });

  it("a model named as the undo is no action", () => {
    const flow: Flow = [
      onStart(TripWorkflowStart).toAction(AgentUndoAction).toFinish(TripNotBookedWorkflowFinish),
    ];

    expect(inputViolations(flow)).toEqual([
      { code: "action.compensator-not-an-action", nodes: ["agent-undo-action"] },
    ]);
  });
});

describe("#1457 the undo of a class", () => {
  it("is the action, its undo class and its undo's declaration; nothing for another class or none", () => {
    const found = undoOf(BookTripAction);

    expect(found?.undo).toBe(CancelBookingAction);
    expect(found?.action).toBe(actionDeclarationOf(BookTripAction));
    expect(found?.compensator).toBe(actionDeclarationOf(CancelBookingAction));
    expect(undoOf(NoCompensationAction)).toBeUndefined();
    expect(undoOf(CancelBookingAction)).toBeUndefined();
    expect(undoOf(TripLetterAgent)).toBeUndefined();
    expect(undoOf(undefined)).toBeUndefined();
    expect(actionDeclarationOf(TripLetterAgent)).toBeUndefined();
    expect(actionDeclarationOf(undefined)).toBeUndefined();
  });

  it("is named by its component name, else its class name; a missing one says so", () => {
    expect(componentLabel(BookTripAction)).toBe("book-trip-action");
    expect(
      componentLabel(
        class Undecorated {
          readonly note = "no decorator";
        },
      ),
    ).toBe("Undecorated");
    expect(componentLabel(undefined)).toBe("undefined (a circular import?)");
  });

  it("the undoable actions of a graph are the well formed ones, by name, with their committer when they have one", () => {
    const flow: Flow = [
      onStart(TripWorkflowStart)
        .toAction(BookTripAction)
        .toAction(ChargeAction)
        .toAction(NoCompensationAction)
        .toAction(ChainedInputAction)
        .toAgent(TripLetterAgent)
        .toFinish(TripNotBookedWorkflowFinish),
    ];

    const found = undoableActionsOf(walkFlow(flow).graph);

    expect([...found.entries()]).toStrictEqual([
      [
        "book-trip-action",
        {
          action: "book-trip-action",
          compensator: "cancel-booking-action",
          committer: "confirm-trip-action",
        },
      ],
      ["charge-action", { action: "charge-action", compensator: "refund-action" }],
    ]);
  });
});

const COMPENSATION_CODES = new Set([
  "flow.uncompensated-action",
  "flow.uncommitted-action",
  "flow.compensation-out-of-order",
  "flow.committer-unreachable",
]);

describe("#1457 the path rules name every action and every finding", () => {
  const pathFindings = (flow: Flow) => {
    count += 1;
    @Workflow({
      defaults: { models: { maxTokens: 1000 } },
      name: `path-findings-${String(count)}-workflow`,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow,
    })
    class PathFindingsWorkflow {}
    return checkWorkflow(PathFindingsWorkflow)
      .errors.filter(({ code }) => COMPENSATION_CODES.has(code))
      .map(({ code, message, nodes }) => ({
        code,
        nodes,
        message: message.replace(/^path-findings-\d+-workflow: /, ""),
      }));
  };

  it("three missing undos are listed with commas and one and", () => {
    const flow: Flow = [
      onStart(TripWorkflowStart)
        .toAction(BookTripAction)
        .toAction(ChargeAction)
        .toAction(HoldSeatAction)
        .toAgent(TripLetterAgent)
        .onError(StepError, toFinish(TripNotBookedWorkflowFinish))
        .toAction(ConfirmTripAction)
        .toFinish(TripBookedWorkflowFinish),
    ];

    expect(pathFindings(flow)).toMatchInlineSnapshot(`
      [
        {
          "code": "flow.uncompensated-action",
          "message": "the .onError(StepError, …) side path after trip-letter-agent reaches trip-not-booked-workflow-finish without notify-agency-action (compensates hold-seat-action), refund-action (compensates charge-action) and cancel-booking-action (compensates book-trip-action); add them to the side path, newest first, or commit the actions before it",
          "nodes": [
            "trip-letter-agent",
            "hold-seat-action",
            "charge-action",
            "book-trip-action",
            "trip-not-booked-workflow-finish",
          ],
        },
      ]
    `);
  });

  it("two different findings are two violations", () => {
    const flow: Flow = [
      onStart(TripWorkflowStart)
        .toAction(BookTripAction)
        .toAgent(TripLetterAgent)
        .onError(StepError, toFinish(TripNotBookedWorkflowFinish))
        .toFinish(TripNotBookedWorkflowFinish),
    ];

    expect(pathFindings(flow).map(({ code }) => code)).toMatchInlineSnapshot(`
      [
        "flow.committer-unreachable",
        "flow.uncommitted-action",
        "flow.uncompensated-action",
      ]
    `);
  });
});
