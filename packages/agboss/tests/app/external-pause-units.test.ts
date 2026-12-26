/**
 * #1356, #1458 (cancel shard) — what a tree frozen from outside or held by the framework does on its own
 * (`external-pause.ts`): which marks freeze it, the refusals of a change or an answer with their texts, and a lease
 * just taken for a frozen tree — the record back to `paused` (with the Held row of the history under a hold), the lease
 * always given back, and the output the tree rests with.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertNotExternallyPaused,
  assertNotHeld,
  frozenOutputOf,
  heldWhileFrozen,
  isExternallyPaused,
} from "../../src/app/external-pause.js";
import type * as CurrentOutput from "../../src/app/current-output.js";
import type { ExecutionOutput } from "../../src/app/types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { ExecutionLeases, HeldExecutionLease } from "../../src/app/execution-leases.js";
import type { TreeMoveParts } from "../../src/app/tree-move-types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import type { ExecutionTree } from "../../src/infrastructure/execution-tree.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionPausedError } from "../../src/app/lease-stopped.js";
import { pausedTreeOf } from "../../src/app/paused-tree.js";
import { NotPausedError } from "../../src/run/resume-agent.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({ currentOutputOf: vi.fn() }));

vi.mock("../../src/app/current-output.js", async (actual) => ({
  ...(await actual<typeof CurrentOutput>()),
  currentOutputOf: mocks.currentOutputOf,
}));

const TREE = asFixture<ExecutionTree>({ tenantId: "acme", rootExecutionId: "root-1" });
const STATE = { tenantId: "acme", threadId: "thread-1", runId: "root-1", startedVersion: "1.0.0" };

type Marks = Awaited<ReturnType<ExecutionLeases["pauseOf"]>>;

const PAUSE = asFixture<Marks>({ pause: { reason: "ops" } });
const HOLD = asFixture<Marks>({
  hold: { reason: HoldReason.NoCompatibleBuild, heldAt: 1, liftAt: null },
});
const NOTHING: Marks = {};

const leasesOf = (marks: Marks) => {
  const pauseOf = vi.fn((_tree: ExecutionTree) => Promise.resolve(marks));
  return { leases: { pauseOf }, pauseOf };
};

beforeEach(() => {
  mocks.currentOutputOf.mockReset();
});

describe("#1341c, #1458: which marks freeze a tree", () => {
  it.each([
    ["an operator's pause", PAUSE, true],
    ["the framework's hold", HOLD, true],
    ["no mark", NOTHING, false],
  ])("%s: frozen is %s", async (_label, marks, frozen) => {
    const { leases, pauseOf } = leasesOf(marks);

    expect(await isExternallyPaused(leases, TREE)).toBe(frozen);
    expect(pauseOf).toHaveBeenCalledWith(TREE);
  });

  it("a store that fails rejects", async () => {
    const leases = { pauseOf: () => Promise.reject(new Error("store down")) };

    await expect(isExternallyPaused(leases, TREE)).rejects.toThrow("store down");
  });
});

describe("#1458: a change to the pauses of a held tree is refused", () => {
  it("a tree under the framework's hold: ExecutionError.Held, its text naming the lift", async () => {
    const { leases } = leasesOf(HOLD);

    const refused = await assertNotHeld(leases, TREE).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(ExecutionError.Held);
    expect(refused).toMatchObject({
      message:
        "the execution is held by the framework: its pauses change after an operator lifts the hold (app.liftHold)",
    });
  });

  it.each([
    ["an operator's pause alone", PAUSE],
    ["no mark", NOTHING],
  ])("%s: nothing is refused", async (_label, marks) => {
    const { leases, pauseOf } = leasesOf(marks);

    await expect(assertNotHeld(leases, TREE)).resolves.toBeUndefined();
    expect(pauseOf).toHaveBeenCalledTimes(1);
  });

  it("no lease store: nothing is refused", async () => {
    await expect(assertNotHeld(undefined, TREE)).resolves.toBeUndefined();
  });
});

describe("#1341c, #1458: an answer to a frozen tree is refused before it is recorded", () => {
  it("under the framework's hold: ExecutionError.Held naming app.liftHold, never app.unpause", async () => {
    const { leases } = leasesOf(HOLD);

    const refused = await assertNotExternallyPaused(leases, TREE).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(ExecutionError.Held);
    expect(refused).toMatchObject({
      message:
        "the execution is held by the framework: an operator lifts the hold (app.liftHold), then answer its pause again",
    });
  });

  it("under an operator's pause: ExecutionError.ExternallyPaused naming app.unpause", async () => {
    const { leases } = leasesOf(PAUSE);

    const refused = await assertNotExternallyPaused(leases, TREE).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(ExecutionError.ExternallyPaused);
    expect(refused).toMatchObject({
      message:
        "the execution is paused from outside (app.pause): app.unpause(threadId) first, then answer its pause again",
    });
  });

  it("a hold beside the pause is the hold's refusal: lifted by app.liftHold, not app.unpause", async () => {
    const { leases } = leasesOf({ ...PAUSE, ...HOLD });

    await expect(assertNotExternallyPaused(leases, TREE)).rejects.toBeInstanceOf(
      ExecutionError.Held,
    );
  });

  it.each([
    ["no mark", leasesOf(NOTHING).leases],
    ["no lease store", undefined],
  ])("%s: the answer goes on", async (_label, leases) => {
    await expect(assertNotExternallyPaused(leases, TREE)).resolves.toBeUndefined();
  });
});

/** The turns of a lease just taken: the root's record, and the compare-and-set that moves it. */
function partsOf(marks: Marks, hasRecord = true, stored: Readonly<Record<string, string>> = {}) {
  const record = hasRecord ? { id: "turn-1", status: "running", ...stored } : undefined;
  const release = vi.fn(() => Promise.resolve());
  const completeIfStatus = vi.fn((..._args: unknown[]) => Promise.resolve(true));
  const findByTenantIdAndRunId = vi.fn((_tenantId: string, _runId: string) =>
    Promise.resolve(record),
  );
  const parts = asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
    deps: { turns: { findByTenantIdAndRunId, completeIfStatus } },
    leases: { pauseOf: () => Promise.resolve(marks) },
    paused: { find: () => Promise.resolve(undefined) },
  });
  const lease = asFixture<HeldExecutionLease>({ release });
  return { parts, lease, release, completeIfStatus, findByTenantIdAndRunId };
}

describe("#1341c, #1458: a lease just taken for a frozen tree", () => {
  it("a tree with no mark is not frozen: false, its record and its lease left to the caller", async () => {
    const { parts, lease, release, completeIfStatus, findByTenantIdAndRunId } = partsOf(NOTHING);

    expect(await heldWhileFrozen(parts, STATE, lease)).toBe(false);

    expect(findByTenantIdAndRunId).not.toHaveBeenCalled();
    expect(completeIfStatus).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it.each([
    ExecutionRecordStatus.Cancelled,
    ExecutionRecordStatus.Stopped,
    ExecutionRecordStatus.Failed,
    ExecutionRecordStatus.Guarded,
  ])(
    "#1609: a tree that ended as %s is not frozen, though its mark outlived the end: false, its lease left to the caller",
    async (status) => {
      for (const marks of [PAUSE, HOLD]) {
        const { parts, lease, release, completeIfStatus } = partsOf(marks, true, {
          threadId: STATE.threadId,
          status,
        });

        expect(await heldWhileFrozen(parts, STATE, lease)).toBe(false);

        expect(completeIfStatus).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["an answered record", { threadId: STATE.threadId, status: "answered" }],
    ["a record of another thread", { threadId: "thread-2", status: "cancelled" }],
  ])(
    "#1609: %s is no such end: the tree is frozen, its lease given back",
    async (_label, stored) => {
      const { parts, lease, release } = partsOf(PAUSE, true, stored);

      expect(await heldWhileFrozen(parts, STATE, lease)).toBe(true);

      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it("under an operator's pause: the record goes from running to paused as a business rest does, the lease is given back", async () => {
    const { parts, lease, release, completeIfStatus, findByTenantIdAndRunId } = partsOf(PAUSE);

    expect(await heldWhileFrozen(parts, STATE, lease)).toBe(true);

    expect(findByTenantIdAndRunId).toHaveBeenCalledWith("acme", "root-1");
    expect(completeIfStatus.mock.calls).toEqual([
      [
        "turn-1",
        ExecutionRecordStatus.Running,
        { id: "turn-1", status: ExecutionRecordStatus.Paused },
      ],
    ]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("under the framework's hold: the thread's status stays Held, by the Hold trigger", async () => {
    const { parts, lease, release, completeIfStatus } = partsOf(HOLD);

    expect(await heldWhileFrozen(parts, STATE, lease)).toBe(true);

    expect(completeIfStatus.mock.calls).toEqual([
      [
        "turn-1",
        ExecutionRecordStatus.Running,
        { id: "turn-1", status: ExecutionRecordStatus.Paused },
        { toStatus: ThreadStatus.Held, trigger: StatusTrigger.Hold },
      ],
    ]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a hold beside the pause is the hold's: the Held status", async () => {
    const { parts, lease, completeIfStatus } = partsOf({ ...PAUSE, ...HOLD });

    expect(await heldWhileFrozen(parts, STATE, lease)).toBe(true);

    expect(completeIfStatus.mock.calls.map((call) => call.length)).toEqual([4]);
  });

  it("a root with no record: nothing to move, the lease is still given back", async () => {
    const { parts, lease, release, completeIfStatus } = partsOf(PAUSE, false);

    expect(await heldWhileFrozen(parts, STATE, lease)).toBe(true);

    expect(completeIfStatus).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a store that fails while the record moves: the failure is the caller's, the lease is given back first", async () => {
    const { parts, lease, release, completeIfStatus } = partsOf(PAUSE);
    completeIfStatus.mockRejectedValueOnce(new Error("store down"));

    await expect(heldWhileFrozen(parts, STATE, lease)).rejects.toThrow("store down");

    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("#1341c, #1458: the output a frozen tree's resume rests with", () => {
  const paused = asFixture<ExecutionOutput>({
    status: ExecutionStatus.Paused,
    executionId: "root-1",
  });
  const finished = asFixture<ExecutionOutput>({
    status: ExecutionStatus.Finished,
    executionId: "root-1",
  });

  it("a tree that is not frozen: undefined, its output never read", async () => {
    const { parts, lease } = partsOf(NOTHING);

    expect(await frozenOutputOf(parts, STATE, lease)).toBeUndefined();
    expect(mocks.currentOutputOf).not.toHaveBeenCalled();
  });

  it("under an operator's pause: the tree's current output as it is — paused, not held", async () => {
    mocks.currentOutputOf.mockResolvedValueOnce(paused);
    const { parts, lease } = partsOf(PAUSE);

    const output = await frozenOutputOf(parts, STATE, lease);

    expect(output).toBe(paused);
    expect(mocks.currentOutputOf).toHaveBeenCalledWith(parts.deps, parts.paused, STATE);
  });

  it("under the framework's hold, the tree still paused: the output is held, with the hold's reason", async () => {
    mocks.currentOutputOf.mockResolvedValueOnce(paused);
    const { parts, lease } = partsOf(HOLD);

    expect(await frozenOutputOf(parts, STATE, lease)).toEqual({
      ...paused,
      isHeld: true,
      holdReason: HoldReason.NoCompatibleBuild,
    });
  });

  it("under the framework's hold, the tree no longer paused (another holder ended it): the output as it is", async () => {
    mocks.currentOutputOf.mockResolvedValueOnce(finished);
    const { parts, lease } = partsOf(HOLD);

    expect(await frozenOutputOf(parts, STATE, lease)).toBe(finished);
  });

  it("isBeforePass: asserts lease before writing and after reading output, and preserves pause/hold metadata", async () => {
    const order: string[] = [];
    const assertHeld = vi.fn(() => {
      order.push("assertHeld");
    });
    const release = vi.fn(() => {
      order.push("release");
      return Promise.resolve();
    });
    const findByTenantIdAndRunId = vi.fn(() =>
      Promise.resolve({ id: "turn-1", status: "running" }),
    );
    const completeIfStatus = vi.fn(() => {
      order.push("record");
      return Promise.resolve(true);
    });
    mocks.currentOutputOf.mockImplementationOnce(() => {
      order.push("read");
      return Promise.resolve(paused);
    });
    const parts = asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
      deps: { turns: { findByTenantIdAndRunId, completeIfStatus } },
      leases: { pauseOf: () => Promise.resolve(PAUSE) },
      paused: { find: () => Promise.resolve(undefined) },
    });
    const lease = asFixture<HeldExecutionLease>({ release, assertHeld });

    const out = await frozenOutputOf(parts, STATE, lease, { isBeforePass: true });
    expect(out).toEqual({ ...paused, isExternallyPaused: true, reason: "ops" });
    expect(order).toEqual(["assertHeld", "record", "read", "assertHeld", "release"]);

    // isBeforePass returns undefined when no pause or hold mark is present
    const release3 = vi.fn(() => Promise.resolve());
    const unfrozenParts = asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
      deps: { turns: { findByTenantIdAndRunId, completeIfStatus } },
      leases: { pauseOf: () => Promise.resolve({}) },
      paused: { find: () => Promise.resolve(undefined) },
    });
    expect(
      await frozenOutputOf(
        unfrozenParts,
        STATE,
        asFixture<HeldExecutionLease>({ release: release3, assertHeld }),
        { isBeforePass: true },
      ),
    ).toBeUndefined();
    expect(release3).not.toHaveBeenCalled();

    // assertHeld failure before write stops recordFrozen and releases lease
    const lost = new Error("lease lost");
    const assertLost = vi.fn(() => {
      throw lost;
    });
    const release2 = vi.fn(() => Promise.resolve());
    const complete2 = vi.fn(() => Promise.resolve(true));
    const parts2 = asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
      deps: { turns: { findByTenantIdAndRunId, completeIfStatus: complete2 } },
      leases: { pauseOf: () => Promise.resolve(PAUSE) },
      paused: { find: () => Promise.resolve(undefined) },
    });
    await expect(
      frozenOutputOf(
        parts2,
        STATE,
        asFixture<HeldExecutionLease>({ release: release2, assertHeld: assertLost }),
        {
          isBeforePass: true,
        },
      ),
    ).rejects.toBe(lost);
    expect(complete2).not.toHaveBeenCalled();
    expect(release2).toHaveBeenCalledOnce();

    // assertHeld false/omitted does not call assertHeld
    const assertNever = vi.fn();
    mocks.currentOutputOf.mockResolvedValueOnce(paused);
    await frozenOutputOf(
      parts2,
      STATE,
      asFixture<HeldExecutionLease>({ release: release2, assertHeld: assertNever }),
      {
        isBeforePass: false,
      },
    );
    expect(assertNever).not.toHaveBeenCalled();

    // pause without reason omits reason field; hold without pause sets isExternallyPaused: false; non-paused output unchanged
    mocks.currentOutputOf.mockResolvedValueOnce(paused);
    const noReason = await frozenOutputOf(
      asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
        deps: { turns: { findByTenantIdAndRunId, completeIfStatus } },
        leases: { pauseOf: () => Promise.resolve(asFixture<Marks>({ pause: {} })) },
        paused: { find: () => Promise.resolve(undefined) },
      }),
      STATE,
      asFixture<HeldExecutionLease>({ release, assertHeld }),
      { isBeforePass: true },
    );
    expect(noReason).toEqual({ ...paused, isExternallyPaused: true });
    expect("reason" in (noReason ?? {})).toBe(false);

    mocks.currentOutputOf.mockResolvedValueOnce(paused);
    const holdOnly = await frozenOutputOf(
      asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
        deps: { turns: { findByTenantIdAndRunId, completeIfStatus } },
        leases: { pauseOf: () => Promise.resolve(HOLD) },
        paused: { find: () => Promise.resolve(undefined) },
      }),
      STATE,
      asFixture<HeldExecutionLease>({ release, assertHeld }),
      { isBeforePass: true },
    );
    expect(holdOnly).toMatchObject({ isExternallyPaused: false, isHeld: true });

    mocks.currentOutputOf.mockResolvedValueOnce(finished);
    const doneOut = await frozenOutputOf(
      parts,
      STATE,
      asFixture<HeldExecutionLease>({ release, assertHeld }),
      {
        isBeforePass: true,
      },
    );
    expect(doneOut).toBe(finished);
  });

  it("isBeforePass: handles NotPausedError and rethrows other errors from currentOutputOf", async () => {
    const release = vi.fn(() => Promise.resolve());
    const assertHeld = vi.fn();
    const findByTenantIdAndRunId = vi.fn(() =>
      Promise.resolve({ id: "turn-1", status: "running" }),
    );
    const completeIfStatus = vi.fn(() => Promise.resolve(true));
    const parts = asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
      deps: {
        config: { name: "w" },
        log: { warn: vi.fn() },
        turns: { findByTenantIdAndRunId, completeIfStatus },
        pause: { checkpointer: { getTuple: () => Promise.resolve(undefined) } },
      },
      leases: { pauseOf: () => Promise.resolve(HOLD) },
      paused: { find: () => Promise.resolve(undefined) },
    });
    const lease = asFixture<HeldExecutionLease>({ release, assertHeld });

    mocks.currentOutputOf.mockRejectedValueOnce(new Error("store boom"));
    await expect(frozenOutputOf(parts, STATE, lease, { isBeforePass: true })).rejects.toThrow(
      "store boom",
    );

    mocks.currentOutputOf.mockRejectedValueOnce(new NotPausedError({ message: "thread-1" }));
    const parked = await frozenOutputOf(parts, STATE, lease, { isBeforePass: true });
    expect(parked).toMatchObject({
      status: ExecutionStatus.Paused,
      isExternallyPaused: false,
      isHeld: true,
    });
  });

  it("isBeforePass: parkFirst runs when record is missing or initial checkpoint is absent", async () => {
    const release = vi.fn(() => Promise.resolve());
    const assertHeld = vi.fn();
    const completeIfStatus = vi.fn(() => Promise.resolve(true));
    const lease = asFixture<HeldExecutionLease>({ release, assertHeld });

    const runCase = async (options: { record: unknown; pause?: unknown; tuple?: unknown }) => {
      const parkFirst = vi.fn(() => Promise.resolve());
      const getTuple = vi.fn(() => Promise.resolve(options.tuple));
      const findByTenantIdAndRunId = vi.fn(() => Promise.resolve(options.record));
      const pause =
        options.pause === undefined
          ? undefined
          : options.pause === "no-saver"
            ? {}
            : { checkpointer: { getTuple } };
      mocks.currentOutputOf.mockResolvedValueOnce(paused);
      await frozenOutputOf(
        asFixture<Pick<TreeMoveParts, "deps" | "leases" | "paused">>({
          deps: { turns: { findByTenantIdAndRunId, completeIfStatus }, pause },
          leases: { pauseOf: () => Promise.resolve(PAUSE) },
          paused: { find: () => Promise.resolve(undefined) },
        }),
        STATE,
        lease,
        { isBeforePass: true, parkFirst },
      );
      return { parkFirst, getTuple };
    };

    const rec = { id: "turn-1", status: "running" };
    // no record -> parks without reading checkpoint
    const noRec = await runCase({ record: undefined, pause: "saver", tuple: { checkpoint: {} } });
    expect(noRec.parkFirst).toHaveBeenCalledOnce();
    expect(noRec.getTuple).not.toHaveBeenCalled();

    // no pause store or no checkpointer -> assumes initial checkpoint exists
    const noPause = await runCase({ record: rec, pause: undefined });
    expect(noPause.parkFirst).not.toHaveBeenCalled();
    const noSaver = await runCase({ record: rec, pause: "no-saver" });
    expect(noSaver.parkFirst).not.toHaveBeenCalled();

    // tuple exists -> does not park
    const hasTuple = await runCase({ record: rec, pause: "saver", tuple: { checkpoint: {} } });
    expect(hasTuple.parkFirst).not.toHaveBeenCalled();
    expect(hasTuple.getTuple).toHaveBeenCalledOnce();

    // tuple absent -> parks
    const missingTuple = await runCase({ record: rec, pause: "saver", tuple: undefined });
    expect(missingTuple.parkFirst).toHaveBeenCalledOnce();
    expect(missingTuple.getTuple).toHaveBeenCalledOnce();
  });
});

describe("#1341c, #1458: how a paused tree reaches a step in flight", () => {
  const withPause = (mode: InterruptMode, reason?: string): Marks =>
    asFixture<Marks>({ pause: { mode, ...(reason === undefined ? {} : { reason }) } });

  it("an operator's pause alone: its own mode and its reason, in the error's details", async () => {
    const { leases, pauseOf } = leasesOf(withPause(InterruptMode.AfterStep, "ops"));

    const found = await pausedTreeOf(leases, TREE, "thread-1");

    expect(found?.mode).toBe(InterruptMode.AfterStep);
    expect(found?.error).toBeInstanceOf(ExecutionPausedError);
    expect(found?.error.message).toBe('thread "thread-1" was paused');
    expect(found?.error.details).toEqual({ reason: "ops" });
    expect(pauseOf).toHaveBeenCalledWith(TREE);
  });

  it("the framework's hold alone is an Immediate freeze, with no reason of an operator", async () => {
    const found = await pausedTreeOf(leasesOf(HOLD).leases, TREE, "thread-1");

    expect(found?.mode).toBe(InterruptMode.Immediate);
    expect(found?.error).toBeInstanceOf(ExecutionPausedError);
    expect(found?.error.message).toBe('thread "thread-1" was paused');
    expect(found?.error.details).toBeUndefined();
  });

  it("a hold beside the pause is the operator's pause: its mode, its reason", async () => {
    const both = asFixture<Marks>({
      ...withPause(InterruptMode.AfterStep, "ops"),
      ...HOLD,
    });

    const found = await pausedTreeOf(leasesOf(both).leases, TREE, "thread-1");

    expect(found?.mode).toBe(InterruptMode.AfterStep);
    expect(found?.error.details).toEqual({ reason: "ops" });
  });

  it("no mark, no lease store or a store that fails: nothing paused, a read that fails never parks a run", async () => {
    expect(await pausedTreeOf(leasesOf(NOTHING).leases, TREE, "thread-1")).toBeUndefined();
    expect(await pausedTreeOf(undefined, TREE, "thread-1")).toBeUndefined();
    expect(
      await pausedTreeOf({ pauseOf: () => Promise.reject(new Error("down")) }, TREE, "thread-1"),
    ).toBeUndefined();
  });
});
