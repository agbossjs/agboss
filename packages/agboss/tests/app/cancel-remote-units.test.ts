/**
 * #1356 (cancel shard) — the cancel or stop of a thread whose execution runs on another instance (#360, #1341b): which roots are
 * asked, what is written for them and what each settled.
 */
import { describe, expect, it, vi } from "vitest";
import { InterruptSettlement, remoteInterrupt } from "../../src/app/cancel-remote.js";
import { CANCEL_REQUEST_KEY, InterruptKind } from "../../src/app/interrupt-requests.js";
import { openAmong } from "./support/open-roots.js";

const THREAD = { tenantId: "acme", threadId: "thread-1" };

const turn = (over: Record<string, unknown>) => ({
  id: "turn-1",
  runId: "run-1",
  threadId: "thread-1",
  tenantId: "acme",
  workflow: "bundle-a",
  status: "running",
  ...over,
});

function partsOf(records: readonly unknown[], now: readonly unknown[] = records) {
  const leases = {
    requestCancel: vi.fn((_tree: unknown, _row?: unknown) => Promise.resolve(true)),
    requestStop: vi.fn((_tree: unknown, _mode: unknown, _row?: unknown) => Promise.resolve(true)),
    markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: false })),
    pauseOf: vi.fn(() => Promise.resolve({})),
  };
  const trees = {
    saveIfAbsentInTree: vi.fn((_tree: unknown, _key: string, _value: unknown) =>
      Promise.resolve(true),
    ),
    deleteAllInTree: vi.fn((_tree: unknown) => Promise.resolve()),
  };
  const turns = {
    findOpenRootsByThread: vi.fn(() => Promise.resolve(openAmong(records))),
    byIds: vi.fn(() => Promise.resolve(now)),
  };
  const parts = {
    deps: { turns, config: { name: "bundle-a", version: "7" } },
    leases,
    trees,
    clock: { now: () => new Date("2026-11-20T10:00:00.000Z") },
  } as never;
  return { parts, leases, trees, turns };
}

describe("#1356: a cancel or stop of a thread that runs elsewhere", () => {
  it("asks nothing and settles None for a thread with no root of this workflow that runs or rests", async () => {
    const made = partsOf([
      turn({ status: "answered" }),
      turn({ workflow: "other" }),
      turn({ status: "failed" }),
    ]);
    expect(await remoteInterrupt(made.parts, THREAD)).toBe(InterruptSettlement.None);
    expect(made.turns.findOpenRootsByThread).toHaveBeenCalledWith("acme", "thread-1");
    expect(made.turns.byIds).not.toHaveBeenCalled();
    expect(made.leases.requestCancel).not.toHaveBeenCalled();
    expect(made.trees.saveIfAbsentInTree).not.toHaveBeenCalled();
  });

  it("writes the request for each running or resting root with a run, and reads them again: Requested", async () => {
    const made = partsOf([
      turn({ id: "t1", runId: "run-1", status: "running" }),
      turn({ id: "t2", runId: null, status: "running" }),
      turn({ id: "t3", runId: "run-3", status: "running" }),
    ]);
    expect(await remoteInterrupt(made.parts, THREAD, { ownerId: "op", reason: "why" })).toBe(
      InterruptSettlement.Requested,
    );
    expect(made.leases.requestCancel.mock.calls.map(([tree]) => tree)).toStrictEqual([
      { tenantId: "acme", rootExecutionId: "run-1" },
      { tenantId: "acme", rootExecutionId: "run-3" },
    ]);
    expect(made.trees.saveIfAbsentInTree).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "run-1" },
      CANCEL_REQUEST_KEY,
      { requestedAt: "2026-11-20T10:00:00.000Z", ownerId: "op", reason: "why" },
    );
    expect(made.turns.byIds).toHaveBeenCalledWith(["t1", "t3"]);
  });

  it("a stop writes the stop's mark and key with its mode", async () => {
    const made = partsOf([turn({})]);
    await remoteInterrupt(made.parts, THREAD, {
      kind: "stop" as never,
      mode: "immediate" as never,
    });
    expect(made.leases.requestStop).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "run-1" },
      "immediate",
      {
        tenantId: "acme",
        threadId: "thread-1",
        toStatus: "stopping",
        trigger: "stop",
      },
    );
    expect(made.leases.requestCancel).not.toHaveBeenCalled();
  });

  it("a command with a mode but no kind is a cancel: the mode is not written", async () => {
    const made = partsOf([turn({})]);
    await remoteInterrupt(made.parts, THREAD, { mode: "after-step" as never });
    expect(made.trees.saveIfAbsentInTree.mock.calls[0]?.[2]).toStrictEqual({
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: null,
    });
  });

  it("a record with no run id is no root to ask, and one that reads so afterwards settles None", async () => {
    const noRun = partsOf([turn({ runId: null })]);
    expect(await remoteInterrupt(noRun.parts, THREAD)).toBe(InterruptSettlement.None);
    expect(noRun.leases.requestCancel).not.toHaveBeenCalled();
    expect(noRun.turns.byIds).not.toHaveBeenCalled();
    const after = partsOf([turn({})], [turn({ runId: null })]);
    expect(await remoteInterrupt(after.parts, THREAD)).toBe(InterruptSettlement.None);
  });

  it.each([
    { asked: undefined, status: "cancelled", settled: InterruptSettlement.Ended },
    { asked: InterruptKind.Cancel, status: "cancelled", settled: InterruptSettlement.Ended },
    { asked: InterruptKind.Stop, status: "stopped", settled: InterruptSettlement.Ended },
    { asked: InterruptKind.Cancel, status: "stopped", settled: InterruptSettlement.None },
    { asked: InterruptKind.Stop, status: "cancelled", settled: InterruptSettlement.None },
    { asked: InterruptKind.Cancel, status: "answered", settled: InterruptSettlement.None },
    { asked: InterruptKind.Cancel, status: "failed", settled: InterruptSettlement.None },
  ])(
    "#1152: asked for $asked and found $status before this call ended it: $settled, its keys gone",
    async ({ asked, status, settled }) => {
      const { parts, trees } = partsOf([turn({ status: "paused" })], [turn({ status })]);

      expect(await remoteInterrupt(parts, THREAD, { kind: asked })).toBe(settled);
      expect(trees.deleteAllInTree).toHaveBeenCalledExactlyOnceWith({
        tenantId: "acme",
        rootExecutionId: "run-1",
      });
    },
  );
});
