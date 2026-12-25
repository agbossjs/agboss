/** #1664: the pauses of an ended tree as the rollups count them: which waited, which nobody answered, which a person corrected. */
import { describe, expect, it } from "vitest";
import { treePausesOf } from "../../src/app/run-pauses.js";
import { PauseResolution, PauseStatus } from "../../src/infrastructure/pause-record.js";
import { launchNodesOf } from "../../src/reflection/run-pauses.js";
import { asFixture } from "../helpers/as-fixture.js";

const NONE: ReadonlyMap<string, string> = new Map();
const ASKED = new Date("2026-12-23T10:00:00.000Z");
const CLOSED = new Date("2026-12-23T10:05:00.000Z");
const state = asFixture<never>({ tenantId: "acme", runId: "root-1", threadId: "thread-1" });

const answered = (resolution: PauseResolution, more: object = {}) => ({
  pauseId: "pause-1",
  executionId: "root-1",
  step: { nodeId: "clerk" },
  resolution,
  askedAt: ASKED,
  resolvedAt: CLOSED,
  toolCall: { tool: "refund-tool" },
  decision: { approved: true },
  ...more,
});

const storesOf = (answers: readonly object[], pauses: readonly object[] = []) =>
  asFixture<never>({
    answers: { findPauseAnswersByTenantIdAndRootExecutionId: () => Promise.resolve(answers) },
    pauses: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve(pauses) },
  });

const COUNTS = { nodeId: "clerk", isOpened: true, isAbandoned: false, isCorrected: false };

describe("the pauses of an ended tree (#1664)", () => {
  it.each([
    [PauseResolution.Replied, {}],
    [PauseResolution.DecidedOnPoll, {}],
    [PauseResolution.Withdrawn, {}],
    [PauseResolution.Expired, { isAbandoned: true }],
    [PauseResolution.DecidedOnExpiry, { isAbandoned: true }],
    [PauseResolution.Cancelled, { isAbandoned: true }],
    [PauseResolution.TreeEnded, { isAbandoned: true }],
    [PauseResolution.Decided, { isOpened: false }],
    [PauseResolution.Reassigned, { isOpened: false }],
  ])("counts a pause closed as %s", async (resolution, counted) => {
    const { pauses, intervals } = await treePausesOf(storesOf([answered(resolution)]), state, NONE);

    expect(pauses).toEqual([{ ...COUNTS, ...counted }]);
    expect(intervals).toEqual([{ askedAt: ASKED, resolvedAt: CLOSED }]);
  });

  it.each([
    ["declined", { decision: { approved: false } }, true],
    ["edited", { decision: { approved: true, overrideInput: { orderId: "o-2" } } }, true],
    ["approved as asked", {}, false],
    ["about no tool call", { decision: { approved: false }, toolCall: undefined }, false],
  ])("an approval %s", async (_how, more, isCorrected) => {
    const { pauses } = await treePausesOf(
      storesOf([answered(PauseResolution.Replied, more)]),
      state,
      NONE,
    );

    expect(pauses).toEqual([{ ...COUNTS, isCorrected }]);
  });

  it("an answer the run never took was given: the pause is not abandoned", async () => {
    const stores = storesOf([answered(PauseResolution.TreeEnded, { isTaken: false })]);

    expect((await treePausesOf(stores, state, NONE)).pauses).toEqual([COUNTS]);
  });

  it("a pause that still waits when the tree has ended is abandoned; a closed one is counted from the log alone", async () => {
    const waiting = { executionId: "root-1", nodeId: "critic", askedAt: ASKED };
    const stores = storesOf(
      [],
      [
        { ...waiting, status: PauseStatus.Pending },
        { ...waiting, status: PauseStatus.Taken },
      ],
    );

    const { pauses, intervals } = await treePausesOf(stores, state, NONE);

    expect(pauses).toEqual([{ ...COUNTS, nodeId: "critic", isAbandoned: true }]);
    expect(intervals).toEqual([{ askedAt: ASKED, resolvedAt: undefined }]);
  });

  it.each([
    ["by its id", "pause-9"],
    ["by its step, when only its channel has its id", undefined],
  ])("a pause the tree's end closes while it is read counts once, %s", async (_how, pauseId) => {
    const waiting = {
      pauseId: "pause-9",
      executionId: "root-1",
      nodeId: "clerk",
      askedAt: ASKED,
      status: PauseStatus.Pending,
    };
    const stores = storesOf([answered(PauseResolution.TreeEnded, { pauseId })], [waiting]);

    const { pauses, intervals } = await treePausesOf(stores, state, NONE);

    expect(pauses).toEqual([{ ...COUNTS, isAbandoned: true }]);
    expect(intervals).toEqual([{ askedAt: ASKED, resolvedAt: CLOSED }]);
  });

  it("reads the pauses that wait before the log they are closed into", async () => {
    const order: string[] = [];
    const read = (what: string) => () => {
      order.push(what);
      return Promise.resolve([]);
    };
    const stores = asFixture<never>({
      answers: { findPauseAnswersByTenantIdAndRootExecutionId: read("log") },
      pauses: { findAllByTenantIdAndRootExecutionId: read("store") },
    });

    await treePausesOf(stores, state, NONE);

    expect(order).toEqual(["store", "log"]);
  });

  it("a child's pause counts at the root's node that launched the child, at any depth", async () => {
    const children = asFixture<never>([
      {
        executionId: "child-1",
        launchedBy: { nodeId: "review-workflow" },
        children: [
          { executionId: "grandchild-1", launchedBy: { nodeId: "inner-workflow" }, children: [] },
        ],
      },
    ]);
    const below = (executionId: string) => answered(PauseResolution.Replied, { executionId });

    const { pauses } = await treePausesOf(
      storesOf([below("child-1"), below("grandchild-1")]),
      state,
      launchNodesOf(children),
    );

    expect(pauses.map((one) => one.nodeId)).toEqual(["review-workflow", "review-workflow"]);
  });

  it("a pause of a child that never ended is placed by its branch keys", async () => {
    const stored = {
      rootExecutionId: "root-1",
      executionId: "child-1",
      nodeId: "clerk",
      askedAt: ASKED,
      status: PauseStatus.Pending,
      branchKeys: ["root-1:review-workflow:1", "child-1:clerk:1"],
    };
    const log = [answered(PauseResolution.Expired, { executionId: "child-1" })];

    const { pauses } = await treePausesOf(storesOf(log, [stored]), state, NONE);

    expect(pauses.map((one) => one.nodeId)).toEqual(["review-workflow", "review-workflow"]);
  });

  it("a pause of an unknown child counts under its own node", async () => {
    const log = [answered(PauseResolution.Expired, { executionId: "lost-1" })];

    const { pauses } = await treePausesOf(storesOf(log), state, NONE);

    expect(pauses.map((one) => one.nodeId)).toEqual(["clerk"]);
  });
});
