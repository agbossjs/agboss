/**
 * #1621 AC1, AC2 — `app.fork` on a real kept execution: the upstream steps do not run again (no model call, no spend),
 * the fork has an execution and a thread of its own, the source is never moved, a fork is a dry run unless it says
 * otherwise, and the refusals come before any model call.
 */
import { describe, expect } from "vitest";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { testWith } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import { asFixture } from "../../helpers/as-fixture.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../../src/infrastructure/execution-history-types.js";
import {
  approvedReply,
  changesReply,
  draftReply,
  DraftKitAgent,
  EditKitAgent,
  ForkLoopApplication,
  KitWorkflowStart,
  ReviewKitAgent,
  SendKitAction,
  SHORTLIST,
} from "./fork-fixture.js";

const test = testWith(ForkLoopApplication);
type Run = Parameters<Parameters<typeof test>[1]>[0];

/** A finished loop (draft, review, edit, review, edit, review) and the agents' stubs that ran it. */
async function ranLoop({ app, mockModel }: Pick<Run, "app" | "mockModel">) {
  const draft = mockModel(DraftKitAgent).thenReturn(draftReply("d1"));
  const review = mockModel(ReviewKitAgent).thenReturn(
    changesReply("c1"),
    changesReply("c2"),
    approvedReply(),
  );
  const edit = mockModel(EditKitAgent).thenReturn(draftReply("d2"), draftReply("d3"));
  const source = await execute(app, KitWorkflowStart, SHORTLIST, { includeRecord: true });
  return { source, draft, review, edit };
}

describe("#1621 AC1: app.fork on the loop", () => {
  test("from review-kit-agent:2: the earlier steps run no more, the fork is a dry run of its own", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    review.thenReturn(approvedReply());

    const forked = await app.fork({
      executionId: source.executionId,
      fromStep: "review-kit-agent:2",
    });

    expect(forked.spend.trace.map((line) => line.caller)).toEqual(["review-kit-agent"]);
    expect(forked.executionId).not.toBe(source.executionId);
    expect(forked.threadId).not.toBe(source.threadId);
    expect(forked.fork).toMatchObject({
      sourceExecutionId: source.executionId,
      sourceThreadId: source.threadId,
      sourceStatus: "finished",
      sourceKind: "execution-history",
      isSurrogated: true,
      forkedFromStep: { nodeId: "review-kit-agent", visitNumber: 2 },
      skippedUpstreamSteps: 5,
      rehydratedSlots: ["ShortlistDto", "OfferDraftDto"],
      appliedOverrides: { mocks: [] },
    });
    expect(forked.path.slice(0, 5)).toEqual(source.path.slice(0, 5));
    expect(forked.path.slice(5)).toEqual([
      "review-kit-agent",
      "take-approval-kit-action",
      "send-kit-action",
      "sent-kit-workflow-finish",
    ]);
    expect(forked.simulation).toBeDefined();
  });

  test("a fork never moves its source: its thread gets no turn, its record is as it was", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    const before = await app.getStatusHistory(source.threadId);
    review.thenReturn(approvedReply());

    await app.fork({ executionId: source.executionId, fromStep: "review-kit-agent:3" });

    expect(await app.getStatusHistory(source.threadId)).toEqual(before);
  });

  test("from the start: the whole run again on a thread of its own", async ({ app, mockModel }) => {
    const { source, draft, review } = await ranLoop({ app, mockModel });
    draft.thenReturn(draftReply("e1"));
    review.thenReturn(approvedReply());

    const forked = await app.fork({
      executionId: source.executionId,
      fromStep: "kit-workflow-start",
    });

    expect(forked.fork.skippedUpstreamSteps).toBe(0);
    expect(forked.spend.trace.map((line) => line.caller)).toEqual([
      "draft-kit-agent",
      "review-kit-agent",
    ]);
  });

  test("from a record the caller exports: nothing is read from the application's history", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    const header = {
      executionId: "elsewhere-1",
      threadId: "elsewhere-thread",
      tenantId: "default",
      workflow: { name: "fork-loop-workflow" },
      status: ExecutionHistoryStatus.Finished,
      start: { name: "kit-workflow-start" },
      input: SHORTLIST,
      contexts: { tenant: {}, execution: {} },
    };
    const exported = asFixture<ExecutionHistoryRecord>({ ...source.record, ...header });
    review.thenReturn(approvedReply());

    const forked = await app.fork({
      executionId: "elsewhere-1",
      fromStep: "review-kit-agent:3",
      records: [exported],
    });

    expect(forked.fork.sourceKind).toBe("exported-record");
    expect(forked.fork.sourceExecutionId).toBe("elsewhere-1");
    expect(forked.fork.sourceThreadId).toBe("elsewhere-thread");
  });
});

describe("#1621 AC3: the refusals come before any model call", () => {
  test("a node that ran twice without a visit, an unknown step, a record nobody kept", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });

    await expect(
      app.fork({ executionId: source.executionId, fromStep: "review-kit-agent" }),
    ).rejects.toBeInstanceOf(ForkError.AmbiguousVisit);
    await expect(
      app.fork({ executionId: source.executionId, fromStep: "nobody" }),
    ).rejects.toBeInstanceOf(ForkError.UnknownStep);
    await expect(
      app.fork({ executionId: "never-kept", fromStep: "review-kit-agent:1" }),
    ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
  });

  test("a live fork of a masked record is refused unless it is allowed", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });

    await expect(
      app.fork({
        executionId: source.executionId,
        fromStep: "review-kit-agent:3",
        dryRun: false,
      }),
    ).rejects.toBeInstanceOf(ForkError.SurrogateLiveRefused);
  });
});

describe("#1621: a live fork", () => {
  test("is kept as an execution that replays its source, and can be forked again", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    review.thenReturn(approvedReply());

    const live = await app.fork({
      executionId: source.executionId,
      fromStep: "review-kit-agent:2",
      dryRun: false,
      allowSurrogateLiveEffects: true,
    });
    const again = await app.fork({
      executionId: live.executionId,
      fromStep: "take-approval-kit-action",
    });

    expect(live.simulation).toBeUndefined();
    expect(again.fork).toMatchObject({
      sourceExecutionId: live.executionId,
      forkedFromStep: { nodeId: "take-approval-kit-action", visitNumber: 1 },
      skippedUpstreamSteps: 6,
    });
  });
});

describe("#1621: no side effect of the steps before the fork runs again", () => {
  test("a live fork past the send does not send again; one before it sends once", async ({
    app,
    mockModel,
    mockAction,
  }) => {
    const { source } = await ranLoop({ app, mockModel });
    const sent = mockAction(SendKitAction);
    const sentBefore = sent.inputs.length;

    await app.fork({
      executionId: source.executionId,
      fromStep: "sent-kit-workflow-finish",
      dryRun: false,
      allowSurrogateLiveEffects: true,
    });
    expect(sent.inputs.length).toBe(sentBefore);

    await app.fork({
      executionId: source.executionId,
      fromStep: "send-kit-action",
      dryRun: false,
      allowSurrogateLiveEffects: true,
    });
    expect(sent.inputs.length).toBe(sentBefore + 1);
  });
});
