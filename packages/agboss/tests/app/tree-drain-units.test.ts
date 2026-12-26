/**
 * #1356 (shard `recovery`) — how a drained tree stands in its kept record (`tree-drain.ts`), on its own: a tree that
 * finished or failed keeps the rest its status says, one a cancel ended keeps the cancel's error and the undo it ran,
 * and only a tree that ended is forgotten — a paused one keeps its keys and its lease is simply given back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { drainTree } from "../../src/app/tree-drain.js";
import { ExecutionStatus } from "../../src/app/types.js";

const mocks = vi.hoisted(
  (): {
    result: unknown;
    cause: unknown;
    kept: unknown[][];
    forgotten: unknown[][];
    passEnded: unknown[][];
    throwError: Error | undefined;
    setUnstored: boolean;
  } => ({
    result: undefined,
    cause: undefined,
    kept: [],
    forgotten: [],
    passEnded: [],
    throwError: undefined,
    setUnstored: false,
  }),
);
vi.mock("../../src/app/drain-passes.js", () => ({
  passesOf: (
    _parts: unknown,
    _steps: unknown,
    _at: unknown,
    run: { readonly held: { readonly undo: { hasUnstoredWrites?: boolean } } },
  ) => {
    if (mocks.setUnstored) run.held.undo.hasUnstoredWrites = true;
    if (mocks.throwError !== undefined) return Promise.reject(mocks.throwError);
    return Promise.resolve(mocks.result);
  },
}));
vi.mock("../../src/app/cancel-watch.js", () => ({
  cancelWatchOf: () => "watch",
  watchedBy: () => () => undefined,
}));
vi.mock("../../src/app/cancelled-output.js", () => ({ cancelCauseOf: () => mocks.cause }));
vi.mock("../../src/app/execution-history.js", () => ({
  keepExecutionRecord: (...args: unknown[]) => {
    mocks.kept.push(args);
    return Promise.resolve();
  },
  historyEndOf: (cause: unknown, compensations: unknown) => ({ ended: cause, compensations }),
  historyRestOf: (status: unknown) => ({ rest: status }),
}));
vi.mock("../../src/app/tree-ends.js", () => ({
  forgetTree: (...args: unknown[]) => {
    mocks.forgotten.push(args);
    return Promise.resolve();
  },
  passEnded: (...args: unknown[]) => {
    mocks.passEnded.push(args);
    return Promise.resolve();
  },
}));
vi.mock("../../src/app/result.js", () => ({
  answeredResultOf: (result: unknown) => Promise.resolve(result),
}));

const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

const drained = async (status: ExecutionStatus) => {
  mocks.result = { status };
  const release = vi.fn(() => Promise.resolve());
  const parts = { deps: { log: { warn: vi.fn() } }, trees: {}, leases: {}, live: {} } as never;
  const output = await drainTree(
    parts,
    {} as never,
    { state: STATE, call: {} },
    {
      lease: { release } as never,
      first: {} as never,
    },
  );
  return { output, release, parts };
};

beforeEach(() => {
  mocks.kept.length = 0;
  mocks.forgotten.length = 0;
  mocks.passEnded.length = 0;
  mocks.cause = undefined;
  mocks.throwError = undefined;
  mocks.setUnstored = false;
});

describe("#699: the kept record of a drained tree", () => {
  it("a tree that ended with no cancel keeps the rest its status says, and is forgotten under no cause", async () => {
    const { output, release, parts } = await drained(ExecutionStatus.Finished);

    expect(output).toEqual({ status: ExecutionStatus.Finished });
    expect(mocks.kept).toEqual([[expect.anything(), STATE, { rest: ExecutionStatus.Finished }]]);
    expect(mocks.forgotten).toEqual([[parts, STATE, undefined]]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("a tree a cancel ended keeps the cancel's error with the undo it ran, and is forgotten under it", async () => {
    const cause = new Error("cancelled");
    mocks.cause = cause;

    const { parts } = await drained(ExecutionStatus.Cancelled);

    expect(mocks.kept).toEqual([
      [expect.anything(), STATE, { ended: cause, compensations: undefined }],
    ]);
    expect(mocks.forgotten).toEqual([[parts, STATE, cause]]);
  });

  it("a tree that rests paused keeps its keys: only its lease goes back", async () => {
    const { release } = await drained(ExecutionStatus.Paused);

    expect(mocks.forgotten).toEqual([]);
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.passEnded[0]?.[4]).toBe(false);
    expect(mocks.passEnded[0]?.[5]).toEqual({});
  });

  it("keeps entries when hasUnstoredWrites is set and forgets a tree whose record ended already", async () => {
    mocks.setUnstored = true;
    await drained(ExecutionStatus.Paused);
    expect(mocks.passEnded[0]?.[4]).toBe(true);

    mocks.setUnstored = false;
    mocks.forgotten.length = 0;
    const { recordEnd } = await import("../../src/run/ended-record.js");
    const { RecordEnd } = await import("../../src/turns/index.js");
    let overError: Error | undefined;
    try {
      await recordEnd(
        { turns: { completeUnderLease: () => Promise.resolve(RecordEnd.AlreadyEnded) } },
        { runId: "root-1", turnId: "t-1" },
        { error: new Error("late"), spent: [] },
      );
    } catch (error) {
      overError = error instanceof Error ? error : new Error("unexpected");
    }
    mocks.throwError = overError;
    await expect(drained(ExecutionStatus.Finished)).rejects.toBe(overError);
    expect(mocks.forgotten).toHaveLength(1);
    expect(mocks.forgotten[0]?.[2]).toBe(overError);
  });
});
