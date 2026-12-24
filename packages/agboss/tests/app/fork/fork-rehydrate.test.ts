/**
 * #1621 AC1, AC3 — the state right before a visit of a kept execution: the scope, the outdated values, the counters and
 * the failure, across a loop, a frontier visit and a handled failure; and every way the record or the step refuses.
 */
import { describe, expect, it } from "vitest";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { rehydrate } from "../../../src/app/fork-rehydrate.js";
import { stepTargetOf } from "../../../src/app/fork-visits.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import { AgentGatedWorkflow } from "../../flow/fixtures/agent-expiry.fixture.js";
import { graphOf, sourceOf } from "./fork-source.js";
import {
  approvedReply,
  changesReply,
  draftReply,
  DraftKitAgent,
  EditKitAgent,
  ForkHandledWorkflow,
  ForkLoopApplication,
  ForkLoopWorkflow,
  KitWorkflowStart,
  ReviewKitAgent,
  SecondKitWorkflowStart,
  SHORTLIST,
} from "./fork-fixture.js";

const test = testWith(ForkLoopApplication);
const loop = graphOf(ForkLoopWorkflow);
const handled = graphOf(ForkHandledWorkflow);
const START = { name: "kit-workflow-start", input: SHORTLIST };
const idsOf = (values: Readonly<Record<string, { readonly valueId: string }>>) =>
  Object.values(values).map((value) => value.valueId);

type Run = Pick<WorkflowFixtures, "app" | "mockModel">;

async function loopSource({ app, mockModel }: Run) {
  mockModel(DraftKitAgent).thenReturn(draftReply("d1"));
  mockModel(ReviewKitAgent).thenReturn(changesReply("c1"), changesReply("c2"), approvedReply());
  mockModel(EditKitAgent).thenReturn(draftReply("d2"), draftReply("d3"));
  const result = await execute(app, KitWorkflowStart, SHORTLIST, { includeRecord: true });
  if (result.record === undefined) throw new Error("no record");
  return result.record;
}

describe("#1621 AC1: a finished loop, at any visit", () => {
  test("the state before review-kit-agent:2: what the first edit left, what it outdated, the counters", async ({
    app,
    mockModel,
  }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    const state = rehydrate(source, loop, "review-kit-agent:2");

    expect(state.target).toEqual({ nodeId: "review-kit-agent", visitNumber: 2, index: 5 });
    expect(idsOf(state.scope)).toEqual([
      "kit-workflow-start:1/ShortlistDto",
      "edit-kit-agent:1/OfferDraftDto",
    ]);
    expect(state.outdatedValues.map((value) => value.valueId)).toEqual([
      "draft-kit-agent:1/OfferDraftDto",
      "review-kit-agent:1/ChangesRequestedDto",
    ]);
    expect(state.outdatedValues[0]?.outdated).toEqual({
      byValueId: "edit-kit-agent:1/OfferDraftDto",
      reason: "replaced",
    });
    expect(state.path).toEqual([
      "kit-workflow-start",
      "draft-kit-agent",
      "review-kit-agent",
      "take-changes-kit-action",
      "edit-kit-agent",
    ]);
    expect(state.visits).toEqual({
      "kit-workflow-start": 1,
      "draft-kit-agent": 1,
      "review-kit-agent": 1,
      "take-changes-kit-action": 1,
      "edit-kit-agent": 1,
    });
    // the draft, the review, the taken changes and the edit: an action is a step too (#1278)
    expect(state.steps).toBe(4);
    expect(state.skippedUpstreamSteps).toBe(5);
    expect(state.rehydratedSlots).toEqual(["ShortlistDto", "OfferDraftDto"]);
    expect(state.start).toBe("kit-workflow-start");
    expect(state.startInput).toEqual(SHORTLIST);
    expect(state.lastError).toBeNull();
    expect(state.sidePath).toBeNull();
    expect(state.handledErrors).toEqual([]);
  });

  test("a value kept in the scope has no mark of the cascade", async ({ app, mockModel }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    const state = rehydrate(source, loop, "review-kit-agent:3");

    expect(state.scope.OfferDraftDto).not.toHaveProperty("outdated");
    expect(state.scope.OfferDraftDto?.valueId).toBe("edit-kit-agent:2/OfferDraftDto");
    expect(state.scope.ChangesRequestedDto).toBeUndefined();
    expect(state.outdatedValues.map((value) => value.valueId)).toContain(
      "review-kit-agent:2/ChangesRequestedDto",
    );
    expect(state.visits["review-kit-agent"]).toBe(2);
  });

  test("a value whose cascade is still ahead is current: the first visit of the review sees the first draft", async ({
    app,
    mockModel,
  }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    const state = rehydrate(source, loop, "review-kit-agent:1");

    expect(idsOf(state.scope)).toEqual([
      "kit-workflow-start:1/ShortlistDto",
      "draft-kit-agent:1/OfferDraftDto",
    ]);
    expect(state.outdatedValues).toEqual([]);
    expect(state.steps).toBe(1);
  });

  test("the start itself: nothing before it, the whole run again", async ({ app, mockModel }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    const state = rehydrate(source, loop, "kit-workflow-start");

    expect(state.target.index).toBe(0);
    expect(state.scope).toEqual({});
    expect(state.outdatedValues).toEqual([]);
    expect(state.path).toEqual([]);
    expect(state.steps).toBe(0);
    expect(state.skippedUpstreamSteps).toBe(0);
    expect(state.startInput).toEqual(SHORTLIST);
  });

  test("a node that ran once needs no visit; a visit never run is unknown", async ({
    app,
    mockModel,
  }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    expect(rehydrate(source, loop, "draft-kit-agent").target.visitNumber).toBe(1);
    expect(rehydrate(source, loop, { nodeId: "edit-kit-agent", visit: 2 }).target.index).toBe(7);
    expect(() => rehydrate(source, loop, "review-kit-agent:4")).toThrow(ForkError.UnknownStep);
  });
});

describe("#1621 AC3: the refusals", () => {
  test("a node that ran twice without a visit lists them", async ({ app, mockModel }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    const error = captured(() => rehydrate(source, loop, "edit-kit-agent"));

    expect(error).toBeInstanceOf(ForkError.AmbiguousVisit);
    expect(error).toMatchObject({
      code: "fork.ambiguous-visit",
      nodeId: "edit-kit-agent",
      visits: ["edit-kit-agent:1", "edit-kit-agent:2"],
    });
  });

  test("an unknown node lists every visit that can be forked from", async ({ app, mockModel }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    const error = captured(() => rehydrate(source, loop, "nobody"));

    expect(error).toBeInstanceOf(ForkError.UnknownStep);
    expect(error).toMatchObject({ code: "fork.unknown-step", nodeId: "nobody" });
    expect((error as ForkError.UnknownStep).targets).toHaveLength(12);
    expect((error as ForkError.UnknownStep).targets[0]).toBe("kit-workflow-start:1");
  });

  test("a step inside a tool loop is no visit", async ({ app, mockModel }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    expect(() => rehydrate(source, loop, "draft-kit-agent:1#iter:3")).toThrow(
      ForkError.UnknownStep,
    );
  });

  it("a branch of a parallel launch and its join name the launching node to fork from", () => {
    const parallel = graphOf(AgentGatedWorkflow);
    const [branch] = [...parallel.branchNodes];
    const [launch] = parallel.launches;
    if (branch === undefined || launch === undefined) throw new Error("no launch");

    for (const nodeId of [branch, launch.joinNodeId])
      expect(captured(() => rehydrate(emptySource(), parallel, nodeId))).toMatchObject({
        code: "fork.parallel-branch-step",
        nodeId,
        launchedBy: "agent-gated-workflow-start",
      });
  });

  test("a state without a value the step needs names the field and who gives it", async ({
    app,
    mockModel,
  }) => {
    const source = sourceOf(await loopSource({ app, mockModel }), START);

    const error = captured(() =>
      rehydrate({ ...source, scope: [], outdatedValues: [] }, loop, "draft-kit-agent"),
    );

    expect(error).toBeInstanceOf(ForkError.MissingInput);
    expect(error).toMatchObject({
      code: "fork.missing-input",
      nodeId: "draft-kit-agent",
      producers: ["kit-workflow-start"],
    });
  });

  it.each([
    ["payloadCompacted", ForkError.PayloadCompacted, "fork.payload-compacted"],
    ["checkpointUnreadable", ForkError.CheckpointUnreadable, "fork.checkpoint-unreadable"],
  ] as const)("a record with %s: refused before any step is read", (flag, Refusal, code) => {
    const source = { ...emptySource(), [flag]: true } as const;

    const error = captured(() => rehydrate(source, loop, "kit-workflow-start"));

    expect(error).toBeInstanceOf(Refusal);
    expect(error).toMatchObject({ code, executionId: "source-1" });
  });

  it("a header row of a run still moving has no state", () => {
    const source = { ...emptySource(), status: ExecutionHistoryStatus.Running };

    const error = captured(() => rehydrate(source, loop, "kit-workflow-start"));

    expect(error).toMatchObject({ code: "fork.running-header", executionId: "source-1" });
  });
});

describe("#1621 AC1: the frontier visit", () => {
  test("a failed run stopped before take-changes-kit-action: that visit is the next one, with the review's value", async ({
    app,
    mockModel,
  }) => {
    const record = await loopSource({ app, mockModel });
    const source = sourceOf({ ...record, steps: record.steps.slice(0, 3) }, START, {
      status: ExecutionHistoryStatus.Failed,
    });

    const state = rehydrate(source, loop, "take-changes-kit-action");

    expect(state.target).toEqual({ nodeId: "take-changes-kit-action", visitNumber: 1, index: 3 });
    expect(idsOf(state.scope)).toEqual([
      "kit-workflow-start:1/ShortlistDto",
      "draft-kit-agent:1/OfferDraftDto",
      "review-kit-agent:1/ChangesRequestedDto",
    ]);
    expect(state.path).toEqual(["kit-workflow-start", "draft-kit-agent", "review-kit-agent"]);
  });

  it("a run that failed at its first step stopped at the start", () => {
    const source = { ...emptySource(), status: ExecutionHistoryStatus.Failed };

    const state = rehydrate(source, loop, "kit-workflow-start");

    expect(state.target).toEqual({ nodeId: "kit-workflow-start", visitNumber: 1, index: 0 });
  });

  test("a finished run has no frontier: its next step is no visit", async ({ app, mockModel }) => {
    const record = await loopSource({ app, mockModel });
    const source = sourceOf({ ...record, steps: record.steps.slice(0, 3) }, START);

    expect(() => rehydrate(source, loop, "take-changes-kit-action")).toThrow(ForkError.UnknownStep);
  });

  test("a paused, stopped and cancelled run have one too", async ({ app, mockModel }) => {
    const record = await loopSource({ app, mockModel });
    for (const status of [
      ExecutionHistoryStatus.Paused,
      ExecutionHistoryStatus.Stopped,
      ExecutionHistoryStatus.Cancelled,
    ])
      expect(
        rehydrate(
          sourceOf({ ...record, steps: record.steps.slice(0, 3) }, START, { status }),
          loop,
          "take-changes-kit-action",
        ).target.index,
      ).toBe(3);
  });

  test("the visit after the last one counts the visits before it", async ({ app, mockModel }) => {
    const record = await loopSource({ app, mockModel });
    // stopped right after review-kit-agent:2 asked for changes: the frontier is take-changes-kit-action:2
    const source = sourceOf({ ...record, steps: record.steps.slice(0, 6) }, START, {
      status: ExecutionHistoryStatus.Stopped,
    });

    expect(rehydrate(source, loop, "take-changes-kit-action:2").target).toEqual({
      nodeId: "take-changes-kit-action",
      visitNumber: 2,
      index: 6,
    });
  });

  test("a decision names where it went: a route, a variant, a launch and none", async ({
    app,
    mockModel,
  }) => {
    const record = await loopSource({ app, mockModel });
    const [first, second] = record.steps;
    if (first === undefined || second === undefined) throw new Error("no steps");
    const stopped = (decision: string | undefined, steps = [first, second]) =>
      sourceOf(
        {
          ...record,
          steps: [
            first,
            { ...second, ...(decision === undefined ? {} : { decision }) },
            ...steps.slice(2),
          ],
        },
        START,
        { status: ExecutionHistoryStatus.Stopped },
      );

    expect(
      rehydrate(stopped("route:review-kit-agent"), loop, "review-kit-agent").target.index,
    ).toBe(2);
    expect(rehydrate(stopped("answer:abc"), loop, "review-kit-agent").target.index).toBe(2);
    expect(() => rehydrate(stopped("launch:a,b"), loop, "review-kit-agent")).toThrow(
      ForkError.UnknownStep,
    );
    expect(() => rehydrate(stopped("route:nowhere"), loop, "review-kit-agent")).toThrow(
      ForkError.UnknownStep,
    );
  });
});

describe("#1621 AC1: a handled failure", () => {
  const handledTest = testWith(ForkLoopApplication);

  handledTest(
    "the handler's visit gets the failure, the side path and the handled record",
    async ({ app }) => {
      const draft = { text: "d" };
      const result = await execute(app, SecondKitWorkflowStart, draft, { includeRecord: true });
      const record = result.record;
      if (record === undefined) throw new Error("no record");
      const source = sourceOf(record, { name: "second-kit-workflow-start", input: draft });

      const state = rehydrate(source, handled, "notify-kit-action");

      expect(state.lastError?.message).toContain("boom");
      expect(state.handledErrors).toHaveLength(1);
      expect(state.handledErrors[0]).toMatchObject({
        at: { name: "boom-kit-action" },
        by: { name: "notify-kit-action" },
      });
      expect(state.sidePath).toEqual({
        next: "notify-kit-action",
        isAfterLimit: false,
        owed: [],
        handled: state.handledErrors[0],
      });
      expect(rehydrate(source, handled, "boom-kit-action").lastError).toBeNull();
      expect(rehydrate(source, handled, "boom-kit-action").sidePath).toBeNull();
    },
  );

  handledTest("a failure no handler takes leaves no frontier", async ({ app }) => {
    const draft = { text: "d" };
    const result = await execute(app, SecondKitWorkflowStart, draft, { includeRecord: true });
    const record = result.record;
    if (record === undefined) throw new Error("no record");
    const [start, boom] = record.steps;
    if (start === undefined || boom?.error === undefined) throw new Error("no failed step");
    const unhandled = { ...boom, error: { ...boom.error, code: "other", lineage: [] } };

    const source = sourceOf(
      { ...record, steps: [start, unhandled] },
      { name: "second-kit-workflow-start", input: draft },
      {
        status: ExecutionHistoryStatus.Failed,
      },
    );

    expect(() => rehydrate(source, handled, "notify-kit-action")).toThrow(ForkError.UnknownStep);
  });
});

describe("#1621: how a step is named", () => {
  it.each([
    ["a", { nodeId: "a" }],
    ["a:2", { nodeId: "a", visit: 2 }],
    ["a:0", { nodeId: "a:0" }],
    ["a:02", { nodeId: "a:02" }],
    ["a:x", { nodeId: "a:x" }],
    ["a:1#iter:3", { nodeId: "a:1#iter", visit: 3 }],
    ["", { nodeId: "" }],
  ])("%s", (text, target) => {
    expect(stepTargetOf(text)).toEqual(target);
  });

  it("an object is the target as it is", () => {
    const target = { nodeId: "a", visit: 4 };

    expect(stepTargetOf(target)).toBe(target);
  });
});

function emptySource() {
  return sourceOf(
    { path: [], scope: [], outdatedValues: [], steps: [], compensations: [] } as never,
    START,
  );
}

function captured(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("it did not throw");
}
