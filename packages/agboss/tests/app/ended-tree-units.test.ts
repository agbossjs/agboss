import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { RecordEnd } from "../../src/turns/index.js";
import { usd, type Usd } from "../../src/units/index.js";
/**
 * #633 (recovery shard) — a tree ended without a pass (`ended-tree.ts`) on its own: the call that
 * fails its record observes `onExecutionError` once, with what the undo ran — an empty list when it
 * ran nothing —, and a call that did not fail the record observes nothing; a lost run's call of
 * unknown cost (#860 D1) is kept with its record and tallied only by the call that failed it.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import {
  endedWithoutPass,
  assertUndoReadable,
  undoBlockedError,
  type EndedTreeParts,
} from "../../src/app/ended-tree.js";
import { endRecordOf } from "../../src/app/ended-tree-record.js";
import { ExecutionCancelledError as CancelledWithReason } from "../../src/core/errors.js";
import { InterruptKind } from "../../src/app/interrupt-requests.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { recordToolCost } from "../../src/finops/usage.js";
import { CompensationReason } from "../../src/flow/compensation.js";
import type { CutOff } from "../../src/app/compensation/left-undone.js";
import { asFixture } from "../helpers/as-fixture.js";

const markTreeUnwindingStub = () => {
  kept.unwound += 1;
  return Promise.resolve();
};
vi.mock("../../src/app/compensation/root-unwind.js", () => ({
  markTreeUnwinding: markTreeUnwindingStub,
}));
vi.mock("../../src/app/compensation/tree-unwind-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/compensation/tree-unwind-state.js")>()),
  markTreeUnwinding: markTreeUnwindingStub,
}));
vi.mock("../../src/app/tree-unwind.js", () => ({
  undoneTreeEnd: (_deps: unknown, _state: unknown, failure: { error: Error }) => {
    kept.undone += 1;
    kept.failures.push(failure);
    if (kept.undoThrow !== undefined) {
      const err = kept.undoThrow;
      kept.undoThrow = undefined;
      return Promise.reject(err);
    }
    return Promise.resolve(failure.error);
  },
}));
vi.mock("../../src/app/held-undo.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/held-undo.js")>()),
  undoHeld: (...args: unknown[]) => {
    kept.heldCalls.push(args);
    const err = args[3];
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  },
}));
vi.mock("../../src/app/compensation/left-undone.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/compensation/left-undone.js")>();
  return {
    ...actual,
    markUnwindingCutOff: (...args: Parameters<typeof actual.markUnwindingCutOff>) => {
      kept.cutCalls.push(args);
      if (kept.cutOff !== undefined) return Promise.resolve(kept.cutOff);
      return actual.markUnwindingCutOff(...args);
    },
    leftUndone: (...args: unknown[]) => {
      kept.leftCalls.push(args);
      return Promise.resolve(kept.leftComps);
    },
  };
});
vi.mock("../../src/app/tree-ends.js", () => ({
  forgetTree: () => {
    kept.forgotten += 1;
    return Promise.resolve();
  },
  treeOf: (state: { tenantId: string; runId: string }) => ({
    tenantId: state.tenantId,
    rootExecutionId: state.runId,
  }),
}));
const kept = vi.hoisted(() => ({
  isUnreadable: false,
  forgotten: 0,
  unwound: 0,
  undone: 0,
  ends: [] as unknown[][],
  tallied: [] as unknown[][],
  lost: [] as unknown[],
  usage: [] as unknown[],
  failures: [] as Record<string, unknown>[],
  undoThrow: undefined as Error | undefined,
  heldCalls: [] as unknown[][],
  cutOff: undefined as CutOff | undefined,
  cutCalls: [] as unknown[][],
  leftCalls: [] as unknown[][],
  leftComps: [{ status: "compensated" }] as unknown[],
}));
vi.mock("../../src/app/execution-history.js", () => ({
  keepExecutionRecord: () => Promise.resolve(),
  historyEndOf: (...args: unknown[]) => {
    kept.ends.push(args);
    return {};
  },
}));
vi.mock("../../src/app/checkpoint-readable.js", () => ({
  isCheckpointUnreadable: () => Promise.resolve(kept.isUnreadable),
}));
vi.mock("../../src/app/lost-attempt.js", () => ({
  lostRunUsageOf: () => Promise.resolve(kept.lost),
  tallyLostRun: (...args: unknown[]) => {
    kept.tallied.push(args);
  },
}));
const shown = vi.hoisted((): { output: unknown } => ({ output: undefined }));
vi.mock("../../src/app/cancelled-output.js", () => ({
  cancelledOutputOf: () => Promise.resolve(shown.output),
  checkpointOf: () => Promise.resolve({ usage: kept.usage }),
}));
vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: () => ({ executionId: "root-1" }),
}));
vi.mock("../../src/run/versions.js", () => ({
  executionVersions: () => ({
    promptVersion: "p1",
    modelVersion: "m1",
    configVersion: "1",
    configHash: "h1",
  }),
}));

const MADE_AT = new Date("2026-01-05T09:00:00.000Z");
const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };

function partsOf(
  isFailedHere: boolean,
  recordThread = "thread-1",
  over: { readonly status: string; readonly stopReason?: string; readonly costUsd?: Usd } = {
    status: "running",
  },
) {
  const onExecutionError = vi.fn(() => Promise.resolve());
  const record = {
    id: "tern-1",
    runId: "root-1",
    threadId: recordThread,
    route: [],
    costUsd: usd(0),
    ...over,
  };
  const findByTenantIdAndRunId = vi.fn(() => Promise.resolve(record));
  const completeIfStatus = vi.fn(() => Promise.resolve(true));
  const end = isFailedHere ? RecordEnd.Written : RecordEnd.AlreadyEnded;
  const completeUnderLease = vi.fn((): Promise<RecordEnd> => Promise.resolve(end));
  const clearFrameworkHold = vi.fn(() => Promise.resolve());
  const onExecutionStop = vi.fn(() => Promise.resolve());
  const onExecutionCancel = vi.fn(() => Promise.resolve());
  const deps: AppDeps = {
    turns: { findByTenantIdAndRunId, completeIfStatus, completeUnderLease },
    observer: { onExecutionError, onExecutionStop, onExecutionCancel },
  } as never;
  const parts: EndedTreeParts = {
    deps,
    paused: { find: () => Promise.resolve(undefined), drop: vi.fn() },
    leases: { clearFrameworkHold },
    trees: new InMemoryExecutionTreeRepository(new InMemoryDatabase()),
  } as never;
  return {
    parts,
    onExecutionError,
    onExecutionStop,
    onExecutionCancel,
    findByTenantIdAndRunId,
    completeIfStatus,
    completeUnderLease,
    clearFrameworkHold,
  };
}

const end = () => ({
  cause: new Error("declined"),
  signal: new AbortController().signal,
  lease: {} as never,
});

describe("#633: endedWithoutPass", () => {
  it("an undo that ran nothing: onExecutionError lists no undo", async () => {
    const { parts, onExecutionError } = partsOf(true);

    const ended = await endedWithoutPass(parts, STATE, end());

    expect(ended.isEnded).toBe(true);
    expect(onExecutionError).toHaveBeenCalledWith(
      expect.objectContaining({ compensations: [], error: ended.error }),
    );
  });

  it("what the undo ran: listed as it ran", async () => {
    const { parts, onExecutionError } = partsOf(true);
    const compensations = [{ status: "compensated" }] as never;

    await endedWithoutPass(parts, STATE, { ...end(), undo: { compensations } });

    expect(onExecutionError).toHaveBeenCalledWith(expect.objectContaining({ compensations }));
  });

  it("#808: the root's record is found by its tenant and id, on its own thread", async () => {
    const { parts, findByTenantIdAndRunId } = partsOf(true);

    expect((await endedWithoutPass(parts, STATE, end())).isEnded).toBe(true);
    expect(findByTenantIdAndRunId).toHaveBeenCalledWith("acme", "root-1");
  });

  it("#808: a record of the run's id on another thread is not the tree's: nothing ended", async () => {
    const { parts, onExecutionError, completeUnderLease } = partsOf(true, "another-thread");

    expect((await endedWithoutPass(parts, STATE, end())).isEnded).toBe(false);
    expect(completeUnderLease).not.toHaveBeenCalled();
    expect(onExecutionError).not.toHaveBeenCalled();
  });

  it("the record ended by another call: nothing observed", async () => {
    const { parts, onExecutionError } = partsOf(false);

    expect((await endedWithoutPass(parts, STATE, end())).isEnded).toBe(false);
    expect(onExecutionError).not.toHaveBeenCalled();
  });

  it("#1850: the record refused as another holder's: handed over, nothing of the tree forgotten, cleared or observed", async () => {
    const made = partsOf(true);
    made.completeUnderLease.mockResolvedValueOnce(RecordEnd.LeaseLost);
    kept.forgotten = 0;
    kept.ends.length = 0;

    await expect(endedWithoutPass(made.parts, STATE, end())).rejects.toBeInstanceOf(
      ExecutionLeaseLostError,
    );

    expect(kept.forgotten).toBe(0);
    expect(kept.ends).toEqual([]);
    expect(made.clearFrameworkHold).not.toHaveBeenCalled();
    expect(made.onExecutionError).not.toHaveBeenCalled();
  });

  it("#860 D1: a lost run's call of unknown cost goes with the record this call ended, tallied once", async () => {
    const lost = [{ caller: "lost-pass:w", costUsd: usd(0) }];
    kept.lost.splice(0, kept.lost.length, ...lost);
    kept.ends.length = 0;
    kept.tallied.length = 0;

    await endedWithoutPass(partsOf(true).parts, STATE, end());
    await endedWithoutPass(partsOf(false).parts, STATE, end());

    expect(kept.ends.map(([, , usage]) => usage)).toEqual([lost]);
    expect(kept.tallied.map(([, state, usage]) => [state, usage])).toEqual([[STATE, lost]]);
    kept.lost.length = 0;
  });

  it.each([
    ["more than its record's last rest", usd(0), 3],
    ["less than its record's last rest", usd(5), 5],
  ])(
    "#1872: what its checkpoint and its tree's keys say it spent, %s: the record's cost, the keys' part kept in its history",
    async (_case, costUsd, expected) => {
      const inKeys = { ...recordToolCost("pay-api", 2), ledgerKey: { id: "k-1", madeAt: MADE_AT } };
      kept.usage.push(recordToolCost("pay-api", 1));
      kept.ends.length = 0;
      kept.tallied.length = 0;
      const { parts, completeUnderLease } = partsOf(true, "thread-1", {
        status: "running",
        costUsd,
      });
      const trees = {
        findByIdInTree: (_tree: unknown, key: string) =>
          Promise.resolve(
            key.endsWith("/0")
              ? JSON.stringify({ executionId: "root-1", usage: [inKeys] })
              : undefined,
          ),
      };

      await endedWithoutPass(asFixture<EndedTreeParts>({ ...parts, trees }), STATE, end());

      expect(completeUnderLease).toHaveBeenCalledWith(
        "tern-1",
        expect.objectContaining({ costUsd: expected }),
        expect.anything(),
        undefined,
      );
      expect(kept.ends.map(([, , usage]) => usage)).toEqual([[inKeys]]);
      // a lost run's calls alone are tallied: these are in the ledger
      expect(kept.tallied.map(([, , usage]) => usage)).toEqual([[]]);
      kept.usage.length = 0;
    },
  );

  it("#1872: keys that do not answer refuse the end before anything of it: tried again, it undoes and is told once", async () => {
    const { parts, onExecutionError, completeIfStatus } = partsOf(true);
    // the look for a lost pass is mocked: the first read is the kept spend's
    const reads = vi
      .fn(() => Promise.resolve(undefined))
      .mockRejectedValueOnce(new Error("the store is away"));
    const readable = asFixture<EndedTreeParts>({ ...parts, trees: { findByIdInTree: reads } });
    const before = { unwound: kept.unwound, undone: kept.undone, forgotten: kept.forgotten };

    await expect(endedWithoutPass(readable, STATE, end())).rejects.toThrow("the store is away");
    expect(kept).toMatchObject(before);
    expect(completeIfStatus).not.toHaveBeenCalled();
    expect(onExecutionError).not.toHaveBeenCalled();

    expect((await endedWithoutPass(readable, STATE, end())).isEnded).toBe(true);
    expect(kept).toMatchObject({
      unwound: before.unwound + 1,
      undone: before.undone + 1,
      forgotten: before.forgotten + 1,
    });
    expect(onExecutionError).toHaveBeenCalledTimes(1);
  });

  it("a tree that ended by a cancel is observed as cancelled, with its undo, spend and reason — by no other observer", async () => {
    const { parts, onExecutionError, onExecutionStop, onExecutionCancel } = partsOf(true);
    shown.output = {
      status: ExecutionStatus.Cancelled,
      compensations: [{ status: "compensated" }],
      spend: { totalUsd: usd(1) },
      reason: "operator",
    };

    await endedWithoutPass(parts, STATE, { ...end(), cause: new ExecutionCancelledError() });

    expect(onExecutionCancel).toHaveBeenCalledWith({
      executionId: "root-1",
      compensations: [{ status: "compensated" }],
      spend: { totalUsd: usd(1) },
      reason: "operator",
    });
    expect(onExecutionStop).not.toHaveBeenCalled();
    expect(onExecutionError).not.toHaveBeenCalled();
    shown.output = undefined;
  });

  it("a tree that ended by a stop is observed as stopped, with its reason and spend only — by no other observer", async () => {
    const { parts, onExecutionError, onExecutionStop, onExecutionCancel } = partsOf(true);
    shown.output = {
      status: ExecutionStatus.Stopped,
      compensations: [],
      spend: { totalUsd: usd(2) },
      reason: "deploy",
    };

    await endedWithoutPass(parts, STATE, { ...end(), cause: new ExecutionCancelledError() });

    expect(onExecutionStop).toHaveBeenCalledWith({
      executionId: "root-1",
      reason: "deploy",
      spend: { totalUsd: usd(2) },
    });
    expect(onExecutionCancel).not.toHaveBeenCalled();
    expect(onExecutionError).not.toHaveBeenCalled();
    shown.output = undefined;
  });

  it("#1458: an ended tree is no longer held — the hold is cleared with the tree's keys", async () => {
    const { parts, clearFrameworkHold: clear } = partsOf(true);

    await endedWithoutPass(parts, STATE, end());

    expect(clear).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "root-1" });
  });

  it("#1458: a cancel of a tree whose checkpoint no key opens is HoldUndoBlocked before any write: nothing marked, ended, forgotten or cleared", async () => {
    kept.isUnreadable = true;
    kept.forgotten = 0;
    kept.unwound = 0;
    const made = partsOf(true);
    const { parts, completeIfStatus, onExecutionError, clearFrameworkHold: clear } = made;

    await expect(endedWithoutPass(parts, STATE, end())).rejects.toMatchObject({
      code: "execution.hold-undo-blocked",
    });

    expect(completeIfStatus).not.toHaveBeenCalled();
    expect(made.completeUnderLease).not.toHaveBeenCalled();
    expect(onExecutionError).not.toHaveBeenCalled();
    expect(kept.forgotten).toBe(0);
    expect(kept.unwound).toBe(0);
    expect(clear).not.toHaveBeenCalled();
    kept.isUnreadable = false;
  });

  it("#1458: a stop of such a tree goes on — it undoes nothing: the unwinding mark is not written, the record is ended, the hold cleared", async () => {
    kept.isUnreadable = true;
    kept.unwound = 0;
    const { parts, completeUnderLease, clearFrameworkHold: clear } = partsOf(true);

    const ended = await endedWithoutPass(parts, STATE, {
      ...end(),
      cause: new ExecutionStoppedError(),
    });

    expect(ended.isEnded).toBe(true);
    expect(kept.unwound).toBe(0);
    expect(completeUnderLease).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledTimes(1);
    kept.isUnreadable = false;
  });

  it("#1458: a readable checkpoint is marked unwinding as before", async () => {
    kept.unwound = 0;
    const { parts } = partsOf(true);

    await endedWithoutPass(parts, STATE, end());

    expect(kept.unwound).toBe(1);
  });

  it("passes alreadyFailed to undoneTreeEnd only when provided and routes thrown errors to undoHeld", async () => {
    kept.failures.length = 0;
    kept.heldCalls.length = 0;
    const { parts } = partsOf(true);

    await endedWithoutPass(parts, STATE, end());
    expect("alreadyFailed" in (kept.failures[0] ?? {})).toBe(false);

    const alreadyFailed = { keys: new Set(["entry-1"]), records: [] };
    await endedWithoutPass(parts, STATE, { ...end(), alreadyFailed });
    expect(kept.failures[1]?.alreadyFailed).toBe(alreadyFailed);

    const boom = new Error("hold me");
    kept.undoThrow = boom;
    await expect(endedWithoutPass(parts, STATE, end())).rejects.toBe(boom);
    expect(kept.heldCalls).toHaveLength(1);
    expect(kept.heldCalls[0]?.[3]).toBe(boom);
  });

  it("drops pause only when stored run matches and deferDropPause is not true", async () => {
    const drop = vi.fn(() => Promise.resolve(undefined));
    const make = (runId: string) => {
      const made = partsOf(true);
      return {
        ...made,
        parts: asFixture<EndedTreeParts>({
          ...made.parts,
          paused: {
            find: () => Promise.resolve({ run: { runId }, workflowVersion: "1", configHash: "h" }),
            drop,
            settle: () => Promise.resolve(),
          },
        }),
      };
    };

    await endedWithoutPass(make("other-run").parts, STATE, end());
    expect(drop).not.toHaveBeenCalled();

    await endedWithoutPass(make("root-1").parts, STATE, { ...end(), deferDropPause: true });
    expect(drop).not.toHaveBeenCalled();

    await endedWithoutPass(make("root-1").parts, STATE, { ...end(), deferDropPause: false });
    expect(drop).toHaveBeenCalledOnce();
  });

  it("records left-undone entries when cutOff is returned unless isHeldStopMissing is true", async () => {
    kept.leftCalls.length = 0;
    kept.cutOff = { reason: CompensationReason.ExecutionCancelled };
    const { parts } = partsOf(true);

    const undo1: { compensations?: unknown[]; isHeldStopMissing?: boolean } = {};
    await endedWithoutPass(parts, STATE, { ...end(), undo: undo1 as never });
    expect(kept.leftCalls).toHaveLength(1);
    expect(undo1.compensations).toEqual(kept.leftComps);

    const undo2: { compensations?: unknown[]; isHeldStopMissing?: boolean } = {
      isHeldStopMissing: true,
    };
    await endedWithoutPass(parts, STATE, { ...end(), undo: undo2 as never });
    expect(kept.leftCalls).toHaveLength(1);
    expect(undo2.compensations).toBeUndefined();
    kept.cutOff = undefined;
  });

  it("passes operator reason in context when ending an existing record", async () => {
    const { parts, completeUnderLease } = partsOf(true);
    const cause = new CancelledWithReason({
      message: "cancelled",
      details: { reason: "ops-request" },
    });
    await endedWithoutPass(parts, STATE, { ...end(), cause });
    expect(completeUnderLease).toHaveBeenCalledWith(
      "tern-1",
      expect.anything(),
      { reason: "ops-request" },
      undefined,
    );
  });

  it("endRecordOf writes a first-pass cancelled record with empty route and task, and skips otherwise", async () => {
    const appendIfRunAbsent = vi.fn(() => Promise.resolve({ isNew: true }));
    const deps = {
      config: { name: "w", version: "1", hash: "h", defaults: {}, agents: {} },
      turns: { appendIfRunAbsent },
    } as never;
    const cancel = new CancelledWithReason({ message: "by user" });

    expect(await endRecordOf(deps, STATE, undefined, cancel, {} as never, [], false)).toBe(false);
    expect(await endRecordOf(deps, STATE, undefined, cancel, {} as never, [])).toBe(false);
    expect(
      await endRecordOf(deps, STATE, undefined, new Error("boom"), {} as never, [], true),
    ).toBe(false);
    expect(appendIfRunAbsent).not.toHaveBeenCalled();

    expect(await endRecordOf(deps, STATE, undefined, cancel, {} as never, [], true)).toBe(true);
    expect(appendIfRunAbsent).toHaveBeenCalledWith(
      expect.objectContaining({
        route: [],
        task: "",
        status: "cancelled",
        stopReason: "by user",
      }),
    );
  });
});

describe("#1152: a tree that was over before this call had its lease", () => {
  const cancel = new ExecutionCancelledError({ message: "by the operator" });
  const stop = new ExecutionStoppedError({ message: "by the operator" });

  it.each([
    { status: "cancelled", cause: cancel, isStopped: false, said: "by the operator" },
    { status: "cancelled", cause: stop, isStopped: false, said: 'thread "thread-1" was cancelled' },
    { status: "stopped", cause: stop, isStopped: true, said: "by the operator" },
    { status: "stopped", cause: cancel, isStopped: true, said: 'thread "thread-1" was stopped' },
    { status: "failed", cause: cancel, isStopped: false, said: "declined" },
    { status: "answered", cause: cancel, isStopped: false, said: "declined" },
  ])(
    "$status, met by $cause.name: nothing undone, marked, dropped or observed; the end is the record's, the cleanup finished",
    async ({ status, cause, isStopped, said }) => {
      kept.undone = 0;
      kept.unwound = 0;
      kept.forgotten = 0;
      kept.isUnreadable = true;
      const made = partsOf(true, "thread-1", { status, stopReason: "declined" });

      const ended = await endedWithoutPass(made.parts, STATE, { ...end(), cause });
      kept.isUnreadable = false;

      expect([kept.undone, kept.unwound, kept.forgotten]).toEqual([0, 0, 1]);
      expect(made.completeIfStatus).not.toHaveBeenCalled();
      expect(made.completeUnderLease).not.toHaveBeenCalled();
      expect(ended.isEnded).toBe(false);
      expect(ended.error.message).toBe(said);
      expect(ended.error instanceof ExecutionStoppedError).toBe(isStopped);
      for (const told of [made.onExecutionCancel, made.onExecutionStop, made.onExecutionError])
        expect(told).not.toHaveBeenCalled();
    },
  );

  it.each(["running", "paused"])("a %s one is undone and ended", async (status) => {
    kept.undone = 0;
    const { parts } = partsOf(true, "thread-1", { status });

    expect((await endedWithoutPass(parts, STATE, end())).isEnded).toBe(true);
    expect(kept.undone).toBe(1);
  });
});

describe("#1458: the cancel of a tree whose checkpoint no key opens is refused up front", () => {
  const deps: AppDeps = asFixture<AppDeps>({});

  it.each([
    { name: "no command", command: undefined, isUnreadable: true, isRefused: true },
    { name: "an empty command", command: {}, isUnreadable: true, isRefused: true },
    {
      name: "a cancel",
      command: { kind: InterruptKind.Cancel },
      isUnreadable: true,
      isRefused: true,
    },
    {
      name: "a stop, which undoes nothing and is not asked",
      command: { kind: InterruptKind.Stop },
      isUnreadable: true,
      isRefused: false,
    },
    {
      name: "a cancel of a readable checkpoint",
      command: { kind: InterruptKind.Cancel },
      isUnreadable: false,
      isRefused: false,
    },
    { name: "no command, readable", command: undefined, isUnreadable: false, isRefused: false },
  ])("$name: refused = $isRefused", async ({ command, isUnreadable, isRefused }) => {
    kept.isUnreadable = isUnreadable;

    const outcome = await assertUndoReadable(
      { deps, trees: new InMemoryExecutionTreeRepository(new InMemoryDatabase()) },
      STATE,
      command,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    kept.isUnreadable = false;

    if (isRefused) expect(outcome).toBeInstanceOf(ExecutionError.HoldUndoBlocked);
    else expect(outcome).toBeUndefined();
  });

  it("names the run and what to do, and says nothing of any value", () => {
    const error = undoBlockedError(STATE);

    expect(error).toBeInstanceOf(ExecutionError.HoldUndoBlocked);
    expect(error.message).toBe(
      "execution root-1 cannot be cancelled: its checkpoint cannot be unsealed, so its undo cannot be read — restore the PII secret and cancel again, or stop it (app.stop)",
    );
  });
});
