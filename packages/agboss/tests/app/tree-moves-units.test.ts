import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { usd } from "../../src/units/index.js";
/**
 * #633 (recovery shard) — moving a tree (`tree-moves.ts`) on its own, every collaborator scripted:
 * the sweep leaves a root a resume of this instance moves, a take that ends the tree (a cancel, an
 * undo under way) runs no pass, a recovery whose record ended meanwhile gives its lease back, and
 * the drain takes each pass's answers once, looks for more only while the tree rests paused and
 * forgets the tree only when it finished.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResumeReason } from "../../src/core/observability.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import type { RecordedAnswer } from "../../src/app/resume.js";
import { treeMovesOf, type TreeMoverParts } from "../../src/app/tree-moves.js";
import { ExecutionStatus, type ExecutionOutput } from "../../src/app/types.js";
import type { InterruptedRun } from "../../src/run/continue-agent.js";
import type { TreeResume } from "../../src/run/resume-map.js";
import { oweDeath, owedDeathOf } from "../../src/app/takeover-owed.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";

const mocks = vi.hoisted(() => ({
  executionEventAt: vi.fn(() => ({})),
  endIfCancelled: vi.fn(),
  endedAtTake: vi.fn(),
  endIfCancelledAtRest: vi.fn(),
  endedUnwindingAtTake: vi.fn(),
  endUnwindingIfFree: vi.fn(),
  isUnwinding: vi.fn(),
  treeResumeNow: vi.fn(),
  markTaken: vi.fn(),
  observedPass: vi.fn(),
  currentOutputOf: vi.fn(),
  forgetTree: vi.fn(),
  passEnded: vi.fn(),
  recoveryPassOf: vi.fn(),
  withTreeOrigin: vi.fn(),
  withKnownContexts: vi.fn(),
  duePausesOf: vi.fn(),
  expirePauses: vi.fn(),
  byIds: vi.fn(),
  unpausedMove: vi.fn(),
  heldAtPlan: vi.fn(),
  announceResume: vi.fn(
    (_observer: unknown, _event: unknown, _reason: ResumeReason, _resume: unknown) =>
      Promise.resolve(),
  ),
}));

vi.mock("../../src/app/cancel-requests.js", () => ({
  endIfCancelled: mocks.endIfCancelled,
  endedAtTake: mocks.endedAtTake,
  endIfCancelledAtRest: mocks.endIfCancelledAtRest,
}));
vi.mock("../../src/app/cancel-watch.js", () => ({
  cancelWatchOf: () => ({ check: () => Promise.resolve() }),
  watchedBy: () => undefined,
}));
vi.mock("../../src/app/unwinding-takeover.js", () => ({
  endedUnwindingAtTake: mocks.endedUnwindingAtTake,
  endUnwindingIfFree: mocks.endUnwindingIfFree,
}));
vi.mock("../../src/flow/runtime/compensation/unwinding-marks.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/flow/runtime/compensation/unwinding-marks.js")
  >()),
  isUnwinding: mocks.isUnwinding,
}));
vi.mock("../../src/app/tree-resume.js", async (actual) => ({
  treeResumeNow: mocks.treeResumeNow,
  markTaken: mocks.markTaken,
  untakenOf: () => Promise.resolve([]),
  announceResume: mocks.announceResume,
  // the unpause's announcement as it is
  announceUnpause: (await actual<typeof import("../../src/app/tree-resume.js")>()).announceUnpause,
  // #853: no lost passes to carry — the call as it is
  callWithLostPasses: (_parts: unknown, _state: unknown, call: unknown) => Promise.resolve(call),
}));
vi.mock("../../src/app/observed-pass.js", () => ({ observedPass: mocks.observedPass }));
// the current output scripted; a resume's refusal of a failed root (#901) as it is
vi.mock("../../src/app/current-output.js", async (actual) => ({
  ...(await actual<typeof import("../../src/app/current-output.js")>()),
  currentOutputOf: mocks.currentOutputOf,
}));
vi.mock("../../src/app/result.js", () => ({
  answeredResultOf: (result: unknown) => Promise.resolve(result),
}));
vi.mock("../../src/app/execution-history.js", () => ({
  keepExecutionRecord: () => Promise.resolve(),
  keepRunningHeader: () => Promise.resolve(),
  historyRestOf: () => ({}),
  historyEndOf: () => ({}),
}));
vi.mock("../../src/app/run-events.js", () => ({ executionEventAt: mocks.executionEventAt }));
vi.mock("../../src/app/tree-origin.js", () => ({
  withTreeOrigin: mocks.withTreeOrigin,
  withKnownContexts: mocks.withKnownContexts,
}));
vi.mock("../../src/app/tree-ends.js", () => ({
  forgetTree: mocks.forgetTree,
  passEnded: mocks.passEnded,
  markedIfWithoutRecovery: () => Promise.resolve(),
  leasedDeps: (deps: unknown) => deps,
  treeOf: (state: { tenantId: string; runId: string }) => ({
    tenantId: state.tenantId,
    rootExecutionId: state.runId,
  }),
}));
// what the expiry's pass reads and does: the due pauses and their expiry (`pause-expiry.ts`)
vi.mock("../../src/app/pause-expiry.js", () => ({
  duePausesOf: mocks.duePausesOf,
  expirePauses: mocks.expirePauses,
}));
vi.mock("../../src/app/unpause-move.js", () => ({ unpausedMove: mocks.unpausedMove }));
vi.mock("../../src/app/framework-hold.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/framework-hold.js")>()),
  heldAtPlan: mocks.heldAtPlan,
}));
vi.mock("../../src/app/recovery-pass.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/recovery-pass.js")>()),
  recoveryPassOf: mocks.recoveryPassOf,
}));

const ROOT = "root-1";
const INTERRUPTED: InterruptedRun = {
  runId: ROOT,
  threadId: "thread-1",
  tenantId: "acme",
  turnId: "tern-1",
  startedVersion: "1.0.0",
};

const output = (status: ExecutionStatus): ExecutionOutput =>
  ({ status, executionId: ROOT }) as never;

const resumeOf = (...pauseIds: string[]): TreeResume => ({
  values: {},
  pauseIds,
  taken: [],
  decisions: [],
  reasons: [],
  hasUnansweredExpiry: false,
  actors: [],
});

/** A held lease that records its release; `taken` is what its take found. */
function leaseOf(
  taken?: HeldExecutionLease["taken"],
): HeldExecutionLease & { readonly released: () => number } {
  let released = 0;
  return {
    release: () => {
      released += 1;
      return Promise.resolve();
    },
    afterEachRenewal: () => undefined,
    released: () => released,
    taken,
  } as never;
}

function partsOf(lease = leaseOf()) {
  const warn = vi.fn();
  const leases = {
    hold: vi.fn(() => Promise.resolve(lease)),
    // not paused from outside (#1341c)
    pauseOf: vi.fn(() => Promise.resolve({})),
    markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: false })),
    tryHold: vi.fn(() => Promise.resolve(lease)),
  };
  const paused = { find: vi.fn(() => Promise.resolve(undefined)), drop: vi.fn() };
  const findByTenantIdAndRunId = vi.fn<() => Promise<unknown>>(() => Promise.resolve(undefined));
  const under = vi.fn((_lease: unknown) => Promise.resolve());
  const parts: TreeMoverParts = {
    deps: {
      config: { version: "2.0.0", name: "desk-workflow" },
      turns: {
        completeIfStatus: vi.fn(() => Promise.resolve(true)),
        byIds: mocks.byIds,
        findByTenantIdAndRunId,
      },
      // the pause the refusal reads its reason from: closed `cancelled` by the tree's end
      pause: {
        pauses: {
          // the drain looks for due pauses at a rest (#941): none here
          findAllByTenantIdAndRootExecutionId: vi.fn(() => Promise.resolve([])),
          findByTenantIdAndPauseId: vi.fn(() =>
            Promise.resolve({
              status: "cancelled",
              resolution: "cancelled",
              resolvedAt: new Date("2026-01-01T00:00:00.000Z"),
            }),
          ),
        },
      },
      log: { warn },
    },
    live: { moving: <T>(move: Promise<T>) => move },
    paused,
    leases,
    trees: { findByIdInTree: vi.fn(() => Promise.resolve(undefined)) },
    clock: { now: () => new Date(0) },
    admissionOf: () => ({ under }),
  } as never;
  const turns = { findByTenantIdAndRunId };
  return { parts, lease, leases, paused, warn, turns, under, moves: treeMovesOf(parts) };
}

const call = { signal: new AbortController().signal } as never;

const answerOf = (startedVersion?: string): RecordedAnswer =>
  ({
    pause: { rootExecutionId: ROOT, threadId: "thread-1", tenantId: "acme" },
    run:
      startedVersion === undefined
        ? undefined
        : { startedVersion, turnId: "tern-1", path: [], cost: { totalUsd: usd(0) } },
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.endIfCancelled.mockResolvedValue(false);
  mocks.endedAtTake.mockResolvedValue(undefined);
  mocks.endIfCancelledAtRest.mockResolvedValue(undefined);
  mocks.isUnwinding.mockResolvedValue(false);
  mocks.treeResumeNow.mockResolvedValue(undefined);
  mocks.markTaken.mockResolvedValue({ isUnmoved: false, hasWorkBelow: false });
  mocks.observedPass.mockResolvedValue(output(ExecutionStatus.Finished));
  mocks.currentOutputOf.mockResolvedValue(output(ExecutionStatus.Paused));
  mocks.forgetTree.mockResolvedValue(undefined);
  mocks.heldAtPlan.mockResolvedValue(undefined);
  mocks.passEnded.mockResolvedValue(undefined);
  mocks.recoveryPassOf.mockResolvedValue({ pass: () => Promise.resolve() });
  mocks.duePausesOf.mockResolvedValue([]);
  mocks.expirePauses.mockResolvedValue(1);
  mocks.byIds.mockResolvedValue([{ status: "paused" }]);
  for (const read of [mocks.withTreeOrigin, mocks.withKnownContexts])
    read.mockImplementation((_deps: unknown, state: unknown) => Promise.resolve(state));
});

describe("#633: the sweep leaves a root a resume of this instance moves", () => {
  it("while a resume waits for the tree's lease: no take, no end — and once it left, both again", async () => {
    const { moves, leases } = partsOf();
    let give = (): void => undefined;
    leases.hold.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          give = () => {
            resolve(leaseOf());
          };
        }),
    );
    mocks.endedAtTake.mockResolvedValueOnce(new Error("cancelled at the take"));
    const resuming = moves.resumed(answerOf("1.0.0"), call);
    await vi.waitFor(() => {
      expect(leases.hold).toHaveBeenCalledOnce();
    });

    const whileBusy = [
      await moves.recovered(INTERRUPTED, call),
      await moves.endIfEnding(INTERRUPTED),
    ];
    const takesWhileBusy = leases.tryHold.mock.calls.length;
    const endsWhileBusy = mocks.endIfCancelled.mock.calls.length;
    give();
    await expect(resuming).rejects.toThrow("cancelled at the take");
    await moves.recovered(INTERRUPTED, call);

    expect(whileBusy).toEqual([undefined, false]);
    expect({ takesWhileBusy, endsWhileBusy }).toEqual({ takesWhileBusy: 0, endsWhileBusy: 0 });
    expect(leases.tryHold).toHaveBeenCalledOnce();
  });

  it("from the resume's start, while the tree's origin is still read", async () => {
    const { moves, leases } = partsOf();
    let read = (): void => undefined;
    mocks.withTreeOrigin.mockImplementationOnce(
      (_deps: unknown, state: unknown) =>
        new Promise((resolve) => {
          read = () => {
            resolve(state);
          };
        }),
    );
    mocks.endedAtTake.mockResolvedValue(new Error("cancelled at the take"));
    const resuming = moves.resumed(answerOf("1.0.0"), call);

    const whileRead = [
      await moves.recovered(INTERRUPTED, call),
      await moves.endIfEnding(INTERRUPTED),
    ];
    const takesWhileRead = leases.tryHold.mock.calls.length;
    const endsWhileRead = mocks.endIfCancelled.mock.calls.length;
    read();
    await expect(resuming).rejects.toThrow("cancelled at the take");

    expect(whileRead).toEqual([undefined, false]);
    expect({ takesWhileRead, endsWhileRead }).toEqual({ takesWhileRead: 0, endsWhileRead: 0 });
  });

  it("a resume whose tree's origin cannot be read leaves the tree to the sweep again", async () => {
    const { moves, leases } = partsOf();
    mocks.withTreeOrigin.mockRejectedValueOnce(new Error("store down"));
    mocks.endedAtTake.mockResolvedValue(new Error("cancelled at the take"));

    await expect(moves.resumed(answerOf("1.0.0"), call)).rejects.toThrow("store down");
    await moves.recovered(INTERRUPTED, call);

    expect(leases.tryHold).toHaveBeenCalledOnce();
  });

  it("a resume starts from the version its run started on; with no run yet, this one's", async () => {
    const { moves } = partsOf();
    mocks.endedAtTake.mockResolvedValue(new Error("ended"));

    await moves.resumed(answerOf("0.9.0"), call).catch(() => undefined);
    await moves.resumed(answerOf(), call).catch(() => undefined);

    const versions = mocks.withTreeOrigin.mock.calls.map(
      ([, state]) => (state as { startedVersion: string }).startedVersion,
    );
    expect(versions).toEqual(["0.9.0", "2.0.0"]);
  });
});

describe("#633: a recovery's take", () => {
  it("ended at the take by a cancel: no pass, nothing recovered", async () => {
    const { moves } = partsOf();
    mocks.endedAtTake.mockResolvedValue(new Error("cancelled"));
    // an undo under way too: the cancel's end is the one
    mocks.isUnwinding.mockResolvedValue(true);

    expect(await moves.recovered(INTERRUPTED, call)).toBeUndefined();
    expect(mocks.recoveryPassOf).not.toHaveBeenCalled();
    expect(mocks.endedUnwindingAtTake).not.toHaveBeenCalled();
  });

  it("an undo under way: finished at the take, no pass", async () => {
    const { moves } = partsOf();
    mocks.isUnwinding.mockResolvedValue(true);
    mocks.endedUnwindingAtTake.mockResolvedValue(new Error("undone"));

    expect(await moves.recovered(INTERRUPTED, call)).toBeUndefined();
    expect(mocks.endedUnwindingAtTake).toHaveBeenCalledOnce();
    expect(mocks.recoveryPassOf).not.toHaveBeenCalled();
  });

  it("its record ended meanwhile: the lease given back, nothing recovered nor logged", async () => {
    const { moves, lease, warn } = partsOf();
    mocks.recoveryPassOf.mockResolvedValue(undefined);

    expect(await moves.recovered(INTERRUPTED, call)).toBeUndefined();
    expect({ released: lease.released(), warned: warn.mock.calls.length }).toEqual({
      released: 1,
      warned: 0,
    });
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it("its pass cannot be read: the lease given back, the error thrown", async () => {
    const { moves, lease } = partsOf();
    mocks.recoveryPassOf.mockRejectedValue(new Error("checkpoint unreadable"));

    await expect(moves.recovered(INTERRUPTED, call)).rejects.toThrow("checkpoint unreadable");
    expect(lease.released()).toBe(1);
  });

  it("recovered: logged with the execution and its tenant, then moved", async () => {
    const { moves, warn } = partsOf();

    expect(await moves.recovered(INTERRUPTED, call)).toMatchObject({
      status: ExecutionStatus.Finished,
    });
    expect(warn).toHaveBeenCalledWith(
      "execution.recovered",
      "execution root-1 is recovered: it continues from its last checkpoint",
      { executionId: ROOT, tenantId: "acme" },
    );
  });

  it("#1614: an answer it takes from a tree nobody held is what was asked of it: no warning", async () => {
    const { moves, warn } = partsOf();
    mocks.recoveryPassOf.mockResolvedValue({
      pass: () => Promise.resolve(),
      resume: { pauseIds: [], decisions: [], actors: [], reasons: [] },
    });

    expect(await moves.recovered(INTERRUPTED, call)).toMatchObject({
      status: ExecutionStatus.Finished,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("#1614: an answer it takes from a holder whose lease ran out is a recovery: warned", async () => {
    const { moves, warn } = partsOf(leaseOf({ token: 6, previousToken: 5 }));
    mocks.recoveryPassOf.mockResolvedValue({
      pass: () => Promise.resolve(),
      resume: { pauseIds: [], decisions: [], actors: [], reasons: [] },
    });

    await moves.recovered(INTERRUPTED, call);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "execution.recovered",
      "execution root-1 is recovered: it continues from its last checkpoint",
      { executionId: ROOT, tenantId: "acme" },
    );
  });

  it("#1611: the pass is given why it took the lease, its token and the one it took over from", async () => {
    const { moves } = partsOf(leaseOf({ token: 6, previousToken: 5 }));

    await moves.recovered(INTERRUPTED, call);

    expect(mocks.recoveryPassOf).toHaveBeenCalledWith(expect.anything(), INTERRUPTED, call, {
      reason: "recovered",
      token: 6,
      previousToken: 5,
    });
  });

  it("#1763: its events are made of what was read under the lease, the origin and the contexts too", async () => {
    const { moves, parts } = partsOf();
    const origin = { application: "caller" } as never;
    const contexts = { tenant: { tenantId: "acme" }, execution: {} } as never;

    await moves.recovered(INTERRUPTED, call, () => Promise.resolve({ origin, contexts }));

    expect(mocks.executionEventAt).toHaveBeenCalledWith(
      expect.objectContaining({ origin, contexts }),
      parts.deps,
    );
  });

  it("#1611: a lease whose take told nothing gives the reason alone", async () => {
    const { moves } = partsOf();

    await moves.recovered(INTERRUPTED, call);

    expect(mocks.recoveryPassOf).toHaveBeenCalledWith(expect.anything(), INTERRUPTED, call, {
      reason: "recovered",
    });
  });
});

describe("#633: a root that is ending", () => {
  it("a cancel request: ended, true", async () => {
    const { moves } = partsOf();
    mocks.endIfCancelled.mockResolvedValue(true);

    expect(await moves.endIfEnding(INTERRUPTED)).toBe(true);
    expect(mocks.isUnwinding).not.toHaveBeenCalled();
  });

  it("neither a cancel nor an undo: false, nothing taken", async () => {
    const { moves } = partsOf();

    expect(await moves.endIfEnding(INTERRUPTED)).toBe(false);
    expect(mocks.endUnwindingIfFree).not.toHaveBeenCalled();
  });

  it("an undo under way: its take decides", async () => {
    const { moves } = partsOf();
    mocks.isUnwinding.mockResolvedValue(true);
    mocks.endUnwindingIfFree.mockResolvedValue(true);

    expect(await moves.endIfEnding(INTERRUPTED)).toBe(true);
  });
});

describe("#901: a resume whose tree failed after its answer was recorded", () => {
  it.each(["failed", "guarded"])(
    "its root's record %s at the take: the lease given back, PauseError.Closed, no pass",
    async (status) => {
      const { moves, paused, lease, turns } = partsOf();
      turns.findByTenantIdAndRunId.mockResolvedValue({ threadId: "thread-1", status });
      mocks.treeResumeNow.mockResolvedValue(resumeOf("pause-1"));
      paused.find.mockResolvedValue(restOf());

      await expect(moves.resumed(answerOf("1.0.0"), call)).rejects.toBeInstanceOf(
        PauseError.Closed,
      );
      expect(lease.released()).toBe(1);
      expect(mocks.observedPass).not.toHaveBeenCalled();
      expect(mocks.treeResumeNow).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["running on its thread", { threadId: "thread-1", status: "running" }],
    ["failed on another thread", { threadId: "thread-2", status: "failed" }],
  ])("a record %s: the pass runs", async (_case, record) => {
    const { moves, paused, turns } = partsOf();
    turns.findByTenantIdAndRunId.mockResolvedValue(record);
    mocks.treeResumeNow.mockResolvedValueOnce(resumeOf("pause-1"));
    paused.find.mockResolvedValue(restOf());
    mocks.observedPass.mockResolvedValue(output(ExecutionStatus.Finished));

    await moves.resumed(answerOf("1.0.0"), call);

    expect(mocks.observedPass).toHaveBeenCalledOnce();
  });
});

/** The tree's stored rest, as the mark of its record reads it. */
const restOf = () =>
  ({ run: { runId: ROOT, turnId: "tern-1", path: [], cost: { totalUsd: usd(0) } } }) as never;

describe("#1179: a resume's `running` mark is made under its lease, never before", () => {
  it("the record is marked after the take of the lease, from `paused`, once an answer is there to take", async () => {
    const { moves, paused, leases, parts } = partsOf();
    mocks.treeResumeNow.mockResolvedValueOnce(resumeOf("pause-1"));
    paused.find.mockResolvedValue(restOf());
    mocks.observedPass.mockResolvedValue(output(ExecutionStatus.Finished));

    await moves.resumed(answerOf("1.0.0"), call);

    const { completeIfStatus } = parts.deps.turns;
    expect(completeIfStatus).toHaveBeenCalledOnce();
    expect(completeIfStatus).toHaveBeenCalledWith("tern-1", "paused", expect.anything());
    const marked = vi.mocked(completeIfStatus).mock.invocationCallOrder[0] ?? 0;
    const held = vi.mocked(leases.hold).mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER;
    expect(marked).toBeGreaterThan(held);
  });

  it("no answer to take (another call's pass took it, the tree rests again): the record is not marked", async () => {
    const { moves, paused, parts } = partsOf();
    mocks.treeResumeNow.mockResolvedValue(undefined);
    paused.find.mockResolvedValue(restOf());

    await moves.resumed(answerOf("1.0.0"), call);

    expect(parts.deps.turns.completeIfStatus).not.toHaveBeenCalled();
  });
});

describe("#1458: a tree whose plan cannot be made is held when the framework holds it, else the error rises", () => {
  const HELD = output(ExecutionStatus.Paused);
  const failure = new Error("checkpoint unreadable");

  it("a resume whose answers cannot be read gives the held output back and keeps the lease it holds", async () => {
    const { moves, lease } = partsOf();
    mocks.treeResumeNow.mockRejectedValue(failure);
    mocks.heldAtPlan.mockResolvedValue(HELD);

    expect(await moves.resumed(answerOf("1.0.0"), call)).toBe(HELD);

    expect(mocks.heldAtPlan).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ runId: ROOT }),
      lease,
      failure,
    );
    expect(lease.released()).toBe(0);
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it("a recovery whose pass cannot be read gives the held output back and keeps the lease it holds", async () => {
    const { moves, lease } = partsOf();
    mocks.recoveryPassOf.mockRejectedValue(failure);
    mocks.heldAtPlan.mockResolvedValue(HELD);

    expect(await moves.recovered(INTERRUPTED, call)).toBe(HELD);

    expect(mocks.heldAtPlan).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ runId: ROOT }),
      lease,
      failure,
    );
    expect(lease.released()).toBe(0);
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it("a tree the framework does not hold has its lease given back and the error rise, on a resume and on a recovery", async () => {
    const resume = partsOf();
    mocks.treeResumeNow.mockRejectedValue(failure);
    const recovery = partsOf();
    mocks.recoveryPassOf.mockRejectedValue(failure);

    await expect(resume.moves.resumed(answerOf("1.0.0"), call)).rejects.toBe(failure);
    await expect(recovery.moves.recovered(INTERRUPTED, call)).rejects.toBe(failure);

    expect([resume.lease.released(), recovery.lease.released()]).toEqual([1, 1]);
  });
});

describe("#633: the drain", () => {
  it("a resume with nothing recorded for this run's pauses: the lease given back, the current output", async () => {
    for (const stored of [undefined, { run: { runId: "another-run" } }]) {
      const { moves, paused, lease } = partsOf();
      mocks.treeResumeNow.mockResolvedValue(resumeOf("pause-1"));
      paused.find.mockResolvedValue(stored as never);

      expect(await moves.resumed(answerOf("1.0.0"), call)).toMatchObject({
        status: ExecutionStatus.Paused,
      });
      expect(lease.released()).toBe(1);
      expect(mocks.observedPass).not.toHaveBeenCalled();
    }
  });

  it("each pass's answers taken once; the next pass never takes the pauses an earlier one did", async () => {
    const { moves, paused } = partsOf();
    const [first, second] = [resumeOf("pause-1", "pause-2"), resumeOf("pause-3")];
    const answers = [first, second];
    // the set the drain hands each look, as it held it then (the drain adds to one set)
    const passed: (readonly string[] | undefined)[] = [];
    mocks.treeResumeNow.mockImplementation(
      (_deps: unknown, _tree: unknown, seen?: ReadonlySet<string>) => {
        passed.push(seen === undefined ? undefined : [...seen]);
        return Promise.resolve(answers.shift());
      },
    );
    paused.find.mockResolvedValue({
      run: { runId: ROOT, turnId: "tern-1", path: [], cost: { totalUsd: usd(0) } },
    } as never);
    mocks.observedPass.mockResolvedValue(output(ExecutionStatus.Paused));

    await moves.resumed(answerOf("1.0.0"), call);

    expect(mocks.markTaken.mock.calls.map((args: unknown[]) => args[1])).toEqual([first, second]);
    expect(passed).toEqual([undefined, ["pause-1", "pause-2"], ["pause-1", "pause-2", "pause-3"]]);
    expect(mocks.forgetTree).not.toHaveBeenCalled();
  });

  it("#1238: a take whose cancel mark cannot be read rejects the resume: no pass runs, no answer is taken", async () => {
    const { moves } = partsOf();
    mocks.endedAtTake.mockRejectedValue(new Error("mark unreadable"));

    await expect(moves.resumed(answerOf("1.0.0"), call)).rejects.toThrow("mark unreadable");
    expect(mocks.treeResumeNow).not.toHaveBeenCalled();
    expect(mocks.markTaken).not.toHaveBeenCalled();
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it("a resume whose answers cannot be read: the lease given back, the error thrown", async () => {
    const { moves, lease } = partsOf();
    mocks.treeResumeNow.mockRejectedValue(new Error("checkpoint unreadable"));

    await expect(moves.resumed(answerOf("1.0.0"), call)).rejects.toThrow("checkpoint unreadable");
    expect(lease.released()).toBe(1);
  });

  it("a finished pass: no answers looked for, the tree forgotten, the lease released", async () => {
    const { moves, lease } = partsOf();

    await moves.recovered(INTERRUPTED, call);

    expect(mocks.treeResumeNow).not.toHaveBeenCalled();
    expect(mocks.forgetTree).toHaveBeenCalledOnce();
    expect(lease.released()).toBe(1);
  });
});

/** The paused run a resting root keeps. */
const STORED = { run: { runId: ROOT, turnId: "tern-1", path: [], cost: { totalUsd: usd(0) } } };

describe("#1878: a death still owed when a move that counts none goes on", () => {
  const limit = { max: 3 };
  const root = { tree: { tenantId: "acme", rootExecutionId: ROOT }, executionId: ROOT };

  /** A mover whose tree owes a death, and what is still owed when its first pass runs. */
  async function owing() {
    const made = partsOf(leaseOf({ token: 7 }));
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await oweDeath(trees, limit, { ...root, token: 5 });
    const deps = { ...made.parts.deps, takeoverLimit: limit };
    const owedAtPass: unknown[] = [];
    mocks.observedPass.mockImplementation(async () => {
      owedAtPass.push((await owedDeathOf(trees, root))?.token);
      return output(ExecutionStatus.Finished);
    });
    made.paused.find.mockResolvedValue(STORED as never);
    return { ...made, moves: treeMovesOf({ ...made.parts, trees, deps }), owedAtPass };
  }

  it("is settled before the pass of an answer", async () => {
    const { moves, owedAtPass } = await owing();
    mocks.treeResumeNow.mockResolvedValueOnce(resumeOf("pause-1")).mockResolvedValue(undefined);

    await moves.resumed(answerOf("1.0.0"), call);

    expect(owedAtPass).toEqual([undefined]);
  });

  it("is settled before the pass of an expiry", async () => {
    const { moves, owedAtPass } = await owing();
    mocks.duePausesOf.mockResolvedValueOnce([{ pauseId: "pause-1" }]).mockResolvedValue([]);
    mocks.treeResumeNow.mockResolvedValueOnce(resumeOf("pause-1")).mockResolvedValue(undefined);

    await moves.expired(INTERRUPTED, call);

    expect(owedAtPass).toEqual([undefined]);
  });
});

describe("#1614: a resume asks under its lease whether this build may take the answer it recorded", () => {
  const answered = (made: ReturnType<typeof partsOf>) => {
    mocks.treeResumeNow.mockResolvedValueOnce(resumeOf("pause-1"));
    made.paused.find.mockResolvedValue(restOf());
    mocks.observedPass.mockResolvedValue(output(ExecutionStatus.Finished));
    mocks.currentOutputOf.mockResolvedValue(output(ExecutionStatus.Paused));
  };

  it("the build that takes it is written on the tree under the lease, before the pass", async () => {
    const made = partsOf();
    answered(made);

    await made.moves.resumed(answerOf("1.0.0"), call);

    expect(made.under).toHaveBeenCalledExactlyOnceWith(made.lease);
    expect(made.leases.hold).toHaveBeenCalledBefore(made.under);
    expect(made.under).toHaveBeenCalledBefore(mocks.observedPass);
  });

  it("another build moved the tree meanwhile: the answer stands, the lease goes back, no pass, and the log says so", async () => {
    const made = partsOf();
    answered(made);
    made.under.mockRejectedValue(
      new ExecutionError.IncompatibleResume({
        ...{ threadId: "thread-1", executionId: ROOT, problems: ["older"] },
        paused: { workflowVersion: "1", configHash: "a" },
        current: { workflowVersion: "1", configHash: "a" },
      }),
    );

    expect(await made.moves.resumed(answerOf("1.0.0"), call)).toMatchObject({
      status: ExecutionStatus.Paused,
    });

    expect(made.lease.released()).toBe(1);
    expect(mocks.observedPass).not.toHaveBeenCalled();
    expect(made.warn).toHaveBeenCalledExactlyOnceWith(
      "recovery.incompatible",
      expect.stringContaining(`the answer of execution ${ROOT} is recorded`),
      { executionId: ROOT, tenantId: "acme" },
    );
  });

  it("a store that fails there: the lease goes back and the error rises", async () => {
    const made = partsOf();
    answered(made);
    const failure = new Error("down");
    made.under.mockRejectedValue(failure);

    await expect(made.moves.resumed(answerOf("1.0.0"), call)).rejects.toBe(failure);

    expect(made.lease.released()).toBe(1);
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it("an answer another call's pass took already: not asked, whatever build this is", async () => {
    const made = partsOf();
    mocks.treeResumeNow.mockResolvedValue(undefined);
    await made.moves.resumed(answerOf("1.0.0"), call);
    expect(made.under).not.toHaveBeenCalled();
  });
});

describe("#1614: the build is admitted under the lease just taken", () => {
  const refused = new Error("another build moved it on");
  const admitting = <TAdmitted>(lease: { released: () => number }, how: () => Promise<TAdmitted>) =>
    vi.fn(() => {
      expect(lease.released()).toBe(0);
      return how();
    });

  it("a recovery: asked after the take, before the pass; a refusal gives the lease back and runs nothing", async () => {
    const { moves, lease, leases } = partsOf();
    const admit = admitting(lease, () => Promise.reject(refused));

    await expect(moves.recovered(INTERRUPTED, call, admit)).rejects.toBe(refused);

    expect(leases.tryHold).toHaveBeenCalledBefore(admit);
    expect(mocks.recoveryPassOf).not.toHaveBeenCalled();
    expect(mocks.heldAtPlan).not.toHaveBeenCalled();
    expect(lease.released()).toBe(1);
  });

  it("a recovery runs as the origin and the owner read under its lease", async () => {
    const { moves, lease } = partsOf();
    const origin = { mesh: "partner" } as never;
    const admit = admitting(lease, () => Promise.resolve({ origin, ownerId: "alice" }));

    await moves.recovered(INTERRUPTED, call, admit);

    const [, interrupted, as] = mocks.recoveryPassOf.mock.calls[0] as unknown[];
    expect(interrupted).toEqual({ ...INTERRUPTED, origin });
    expect(as).toMatchObject({ ownerId: "alice" });
  });

  it("a recovery that loses the lease, or finds the tree ended at the take, asks nothing", async () => {
    const { moves, lease, leases } = partsOf();
    const admit = admitting(lease, () => Promise.resolve({}));
    leases.tryHold.mockResolvedValueOnce(undefined as never);

    await moves.recovered(INTERRUPTED, call, admit);
    mocks.endedAtTake.mockResolvedValueOnce(new Error("cancelled at the take"));
    await moves.recovered(INTERRUPTED, call, admit);

    expect(admit).not.toHaveBeenCalled();
    await moves.recovered(INTERRUPTED, call, admit);
    expect(admit).toHaveBeenCalledOnce();
    expect(mocks.recoveryPassOf).toHaveBeenCalledOnce();
  });

  it("an expiry: only of a tree that rests, before its look counts it and before a pause expires", async () => {
    const { moves, lease, paused } = partsOf();
    paused.find.mockResolvedValue(STORED as never);
    const onTaken = vi.fn();
    const admit = admitting(lease, () => Promise.reject(refused));

    await expect(moves.expired(INTERRUPTED, call, { admit, onTaken })).rejects.toBe(refused);

    expect(onTaken).not.toHaveBeenCalled();
    expect(mocks.duePausesOf).not.toHaveBeenCalled();
    expect(lease.released()).toBe(1);
  });

  it("an expiry of a tree that moves asks nothing", async () => {
    const { moves, lease } = partsOf();
    mocks.byIds.mockResolvedValueOnce([{ status: "running" }]);
    const admit = admitting(lease, () => Promise.resolve());
    const onTaken = vi.fn();

    await moves.expired(INTERRUPTED, call, { admit, onTaken });

    expect(admit).not.toHaveBeenCalled();
    expect(onTaken).not.toHaveBeenCalled();
  });
});

describe("#941: the expiry look's move (expired)", () => {
  it("a root a resume of this instance moves is left alone: no take", async () => {
    const { moves, leases } = partsOf();
    leases.hold.mockImplementationOnce(() => new Promise(() => undefined));
    void moves.resumed(answerOf("1.0.0"), call);
    await vi.waitFor(() => {
      expect(leases.hold).toHaveBeenCalledOnce();
    });

    await moves.expired(INTERRUPTED, call);

    expect(leases.tryHold).not.toHaveBeenCalled();
  });

  it("a lease that is not free: skipped — its holder's drain, or a later look, does it", async () => {
    const { moves, leases } = partsOf();
    leases.tryHold.mockResolvedValueOnce(undefined as never);

    await moves.expired(INTERRUPTED, call);

    expect(mocks.endedAtTake).not.toHaveBeenCalled();
    expect(mocks.duePausesOf).not.toHaveBeenCalled();
  });

  it("a cancel request (or an undo) at the take ends the tree: no expiry is asked — a cancel beats an expiry", async () => {
    const { moves } = partsOf();
    mocks.endedAtTake.mockResolvedValueOnce(new Error("cancelled at the take"));

    await moves.expired(INTERRUPTED, call);

    expect(mocks.duePausesOf).not.toHaveBeenCalled();
    expect(mocks.byIds).not.toHaveBeenCalled();
  });

  it("a root whose record runs: released, nothing marked or asked (its drain expires the pause before it rests)", async () => {
    const { moves, lease } = partsOf();
    mocks.byIds.mockResolvedValueOnce([{ status: "running" }]);

    await moves.expired(INTERRUPTED, call);

    expect(mocks.duePausesOf).not.toHaveBeenCalled();
    expect(lease.released()).toBe(1);
  });

  it("a root whose record ended: its tree's end is finished (#939's orphan path), the lease released", async () => {
    const { moves, lease } = partsOf();
    mocks.byIds.mockResolvedValueOnce([{ status: "failed", stopReason: "boom", threadId: "t" }]);

    await moves.expired(INTERRUPTED, call);

    expect(mocks.forgetTree).toHaveBeenCalledOnce();
    expect(mocks.duePausesOf).not.toHaveBeenCalled();
    expect(lease.released()).toBe(1);
  });

  it("a resting root with nothing due: released, no pass", async () => {
    const { moves, lease, paused } = partsOf();
    paused.find.mockResolvedValue(STORED as never);

    await moves.expired(INTERRUPTED, call);

    expect(mocks.duePausesOf).toHaveBeenCalledOnce();
    expect(mocks.observedPass).not.toHaveBeenCalled();
    expect(lease.released()).toBe(1);
  });

  it("a resting root with a due pause: the pass the expiry started runs under the held lease and releases it", async () => {
    const { moves, lease, paused } = partsOf();
    paused.find.mockResolvedValue(STORED as never);
    mocks.duePausesOf.mockResolvedValueOnce([{ pauseId: "p-1" }]);
    mocks.treeResumeNow.mockResolvedValueOnce({ values: {}, pauseIds: ["p-1"], taken: [] });

    await moves.expired(INTERRUPTED, call);

    expect(mocks.expirePauses).toHaveBeenCalledOnce();
    // the pass the expiry starts is announced once, as an expiry (#941)
    expect(mocks.announceResume).toHaveBeenCalledOnce();
    expect(mocks.announceResume.mock.calls[0]?.[2]).toBe(ResumeReason.Expired);
    expect(mocks.observedPass).toHaveBeenCalledOnce();
    expect(lease.released()).toBe(1);
  });

  it("a failure while expiring gives the lease back and is the look's to report", async () => {
    const { moves, lease, paused } = partsOf();
    paused.find.mockResolvedValue(STORED as never);
    mocks.duePausesOf.mockRejectedValueOnce(new Error("the store is down"));

    await expect(moves.expired(INTERRUPTED, call)).rejects.toThrow("the store is down");

    expect(lease.released()).toBe(1);
  });
});

/** A held lease whose release ends as `how` says. */
function leaseReleasing(how: () => Promise<void>): HeldExecutionLease {
  return { release: how, afterEachRenewal: () => undefined } as never;
}

describe("#928: a release that fails after the tree's terminal record is durable changes nothing", () => {
  const failing = (): Promise<void> => Promise.reject(new Error("the store is gone"));

  it("a finished tree: the result is returned, the failure logged with the execution and its tenant", async () => {
    const { moves, warn } = partsOf(leaseReleasing(failing) as never);

    const result = await moves.recovered(INTERRUPTED, call);

    expect(result).toMatchObject({ status: ExecutionStatus.Finished });
    expect(warn).toHaveBeenCalledWith(
      "execution.lease-release-failed",
      `the lease of execution ${ROOT} was not released after its end (Error: the store is gone): it expires`,
      { executionId: ROOT, tenantId: "acme" },
    );
  });

  it("a failed tree: the tree's own error is thrown, the failure logged", async () => {
    const { moves, warn } = partsOf(leaseReleasing(failing) as never);
    mocks.observedPass.mockRejectedValue(new Error("the charge failed"));

    await expect(moves.recovered(INTERRUPTED, call)).rejects.toThrow("the charge failed");
    expect(warn).toHaveBeenCalledWith(
      "execution.lease-release-failed",
      expect.stringContaining("the store is gone"),
      expect.anything(),
    );
  });

  it("a tree that rests paused is not ended: its release failure is the caller's, nothing logged for it", async () => {
    const { moves, warn } = partsOf(leaseReleasing(failing) as never);
    mocks.observedPass.mockResolvedValue(output(ExecutionStatus.Paused));

    await expect(moves.recovered(INTERRUPTED, call)).rejects.toThrow("the store is gone");
    expect(warn).not.toHaveBeenCalledWith(
      "execution.lease-release-failed",
      expect.anything(),
      expect.anything(),
    );
  });

  it("a tree handed over has no terminal record: its release failure is the caller's, nothing logged for it", async () => {
    const { moves, warn } = partsOf(leaseReleasing(failing) as never);
    mocks.observedPass.mockRejectedValue(new ExecutionLeaseLostError({ rootExecutionId: ROOT }));

    await expect(moves.recovered(INTERRUPTED, call)).rejects.toThrow("the store is gone");
    expect(warn).not.toHaveBeenCalledWith(
      "execution.lease-release-failed",
      expect.anything(),
      expect.anything(),
    );
  });
});

describe("#1356: the lift of an operator's pause", () => {
  const command = { ownerId: "ops-1", reason: "lifted" };
  const hooksOf = async (parts: TreeMoverParts, moves: ReturnType<typeof treeMovesOf>) => {
    mocks.unpausedMove.mockResolvedValueOnce(output(ExecutionStatus.Paused));
    await moves.unpaused(
      { runId: ROOT, threadId: "thread-1", tenantId: "acme", startedVersion: "1.0.0" },
      call,
      command,
    );
    return mocks.unpausedMove.mock.calls[0]?.[1] as {
      endedAtTake: (state: unknown, lease: unknown) => Promise<unknown>;
      announce: (
        reason: ResumeReason,
        resume: unknown,
        state: unknown,
        unpauseReason?: string,
      ) => Promise<void>;
      drained: (state: unknown, lease: unknown, planned: unknown) => Promise<unknown>;
    };
  };
  const STATE = { runId: ROOT, threadId: "thread-1", tenantId: "acme", startedVersion: "1.0.0" };

  it("is moved with the parts, its state, its call and its command, and returns what the move gave", async () => {
    const { parts, moves } = partsOf();
    mocks.unpausedMove.mockResolvedValueOnce(output(ExecutionStatus.Finished));

    expect(await moves.unpaused(STATE, call, command)).toEqual(output(ExecutionStatus.Finished));

    expect(mocks.unpausedMove).toHaveBeenCalledWith(
      parts,
      expect.any(Object),
      STATE,
      call,
      command,
    );
  });

  it("holds the sweep off the tree while it moves, a failure included, and not after", async () => {
    const { moves } = partsOf();
    let end: (value: unknown) => void = () => undefined;
    mocks.unpausedMove.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          end = resolve;
        }),
    );
    const moving = moves.unpaused(STATE, call, command);

    expect(await moves.recovered(INTERRUPTED, call)).toBeUndefined();
    expect(await moves.endIfEnding(INTERRUPTED)).toBe(false);
    expect(mocks.endIfCancelled).not.toHaveBeenCalled();
    end(output(ExecutionStatus.Paused));
    await moving;
    await moves.endIfEnding(INTERRUPTED);
    expect(mocks.endIfCancelled).toHaveBeenCalledOnce();

    mocks.endIfCancelled.mockClear();
    mocks.unpausedMove.mockRejectedValueOnce(new Error("lift failed"));
    await expect(moves.unpaused(STATE, call, command)).rejects.toThrow("lift failed");
    await moves.endIfEnding(INTERRUPTED);
    expect(mocks.endIfCancelled).toHaveBeenCalledOnce();
  });

  it("holds the sweep off the tree from its start, while the contexts of its events are read (#1763)", async () => {
    const { moves } = partsOf();
    let read = (): void => undefined;
    mocks.withKnownContexts.mockImplementationOnce(
      (_deps: unknown, state: unknown) =>
        new Promise((resolve) => {
          read = () => {
            resolve(state);
          };
        }),
    );
    mocks.unpausedMove.mockResolvedValueOnce(output(ExecutionStatus.Paused));
    const moving = moves.unpaused(STATE, call, command);

    expect(await moves.endIfEnding(INTERRUPTED)).toBe(false);
    expect(mocks.endIfCancelled).not.toHaveBeenCalled();
    read();
    await moving;
  });

  it("its take ends the tree for a cancel or an undo, never for the freeze it lifts", async () => {
    const { parts, moves } = partsOf();
    const hooks = await hooksOf(parts, moves);
    const lease = leaseOf();
    Reflect.set(parts.leases, "pauseOf", () => Promise.resolve({ pause: { reason: "ops" } }));

    expect(await hooks.endedAtTake(STATE, lease)).toBeUndefined();

    const cancelled = new Error("cancelled at the take");
    mocks.endedAtTake.mockResolvedValueOnce(cancelled);
    expect(await hooks.endedAtTake(STATE, lease)).toBe(cancelled);
  });

  it("is announced as an unpause with the event, no decision, no actor and the operator's reason when there is one; any other reason as a resume is", async () => {
    const { parts, moves } = partsOf();
    const onExecutionResume = vi.fn((_event: unknown) => Promise.resolve());
    Reflect.set(parts.deps, "observer", { onExecutionResume });
    const hooks = await hooksOf(parts, moves);

    await hooks.announce(ResumeReason.Unpaused, undefined, STATE, "after the deploy");
    await hooks.announce(ResumeReason.Unpaused, undefined, STATE);
    await hooks.announce(ResumeReason.Answered, resumeOf("p-1"), STATE);

    expect(onExecutionResume.mock.calls).toEqual([
      [
        {
          reason: ResumeReason.Unpaused,
          decision: undefined,
          actor: undefined,
          unpauseReason: "after the deploy",
        },
      ],
      [{ reason: ResumeReason.Unpaused, decision: undefined, actor: undefined }],
    ]);
    expect(Object.keys(onExecutionResume.mock.calls[1]?.[0] ?? {})).toEqual([
      "reason",
      "decision",
      "actor",
    ]);
    expect(mocks.announceResume).toHaveBeenCalledOnce();
    expect(mocks.announceResume.mock.calls[0]?.slice(2)).toEqual([
      ResumeReason.Answered,
      resumeOf("p-1"),
    ]);
  });
});

describe("tree-moves: first, pins, admissionOf, takeover limit, expiry isLook", () => {
  it("first() works without pins and wraps parkFirst with leasedDeps when given", async () => {
    const made = partsOf();
    const takeEnd = await import("../../src/app/take-end.js");
    const spy = vi.spyOn(takeEnd, "endedAtTakeOf");
    const trees = {
      findByIdInTree: vi.fn(() => Promise.resolve(undefined)),
      saveIfAbsentInTree: vi.fn(() => Promise.resolve()),
    };
    const parts = {
      ...made.parts,
      trees,
      pins: undefined,
      deps: { ...made.parts.deps, executionHistory: undefined },
    } as never;
    const moves = treeMovesOf(parts);
    const state = { runId: ROOT, threadId: "thread-1", tenantId: "acme", startedVersion: "1.0.0" };
    const pass = vi.fn(() => Promise.resolve(output(ExecutionStatus.Finished))) as never;
    const parkFirst = vi.fn(() => Promise.resolve());
    try {
      const noPark = await moves.first(state, call, pass, made.lease);
      expect(noPark).toMatchObject({ status: ExecutionStatus.Finished });
      expect(spy.mock.calls[0]?.[3]).toMatchObject({ isFirstPass: true });
      const firstOpts = spy.mock.calls[0]?.[3] as { parkFirst?: unknown };
      expect(firstOpts.parkFirst).toBeUndefined();

      await moves.first(state, call, pass, made.lease, parkFirst);
      const opts = spy.mock.calls[1]?.[3] as {
        isFirstPass?: boolean;
        parkFirst?: (at: unknown) => Promise<void>;
      };
      expect(opts.isFirstPass).toBe(true);
      expect(opts.parkFirst).toBeDefined();
      await opts.parkFirst?.(made.lease);
      expect(parkFirst).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it("resumed() skips moving when pins say another instance owns the tree", async () => {
    const made = partsOf();
    const parts = {
      ...made.parts,
      pins: { movesHere: vi.fn(() => Promise.resolve(false)), begun: vi.fn() },
    } as never;
    const moves = treeMovesOf(parts);

    const res = await moves.resumed(answerOf("1.0.0"), call);
    expect(res).toMatchObject({ status: ExecutionStatus.Paused });
    expect(made.leases.hold).not.toHaveBeenCalled();
  });

  it("resumed() continues when admissionOf is undefined", async () => {
    const made = partsOf();
    made.paused.find.mockResolvedValue(restOf());
    mocks.treeResumeNow.mockResolvedValueOnce(resumeOf("pause-1"));
    mocks.observedPass.mockResolvedValueOnce(output(ExecutionStatus.Finished));
    const parts = { ...made.parts, admissionOf: undefined } as never;
    const moves = treeMovesOf(parts);

    const res = await moves.resumed(answerOf("1.0.0"), call);
    expect(res).toMatchObject({ status: ExecutionStatus.Finished });
    expect(mocks.observedPass).toHaveBeenCalledOnce();
  });

  it("recovered() returns held output when takeover limit is reached", async () => {
    const made = partsOf();
    const holdMod = await import("../../src/app/takeover-hold.js");
    const held = output(ExecutionStatus.Paused);
    const spy = vi.spyOn(holdMod, "heldAtTakeoverLimit").mockResolvedValueOnce(held);
    try {
      expect(await made.moves.recovered(INTERRUPTED, call)).toBe(held);
      expect(mocks.recoveryPassOf).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("expired() calls endedAtTakeOf with isLook: true", async () => {
    const made = partsOf();
    const takeEnd = await import("../../src/app/take-end.js");
    const spy = vi.spyOn(takeEnd, "endedAtTakeOf");
    try {
      await made.moves.expired(INTERRUPTED, call);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ isLook: true }),
        expect.anything(),
        made.lease,
      );
    } finally {
      spy.mockRestore();
    }
  });
});
