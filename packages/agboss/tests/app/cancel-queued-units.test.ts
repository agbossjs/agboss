/**
 * #1614 AC4: `app.cancel` and `app.stop` of queued roots, on fakes of the queue, the records and the tree's marks — which
 * rows are withdrawn, which records are ended, which roots are asked and by whom, and what each answer counts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertUndoReadable } from "../../src/app/ended-tree.js";
import { markedOnly } from "../../src/app/cancel-marked.js";
import { interruptedQueued, withdrawnRoot } from "../../src/app/cancel-queued.js";
import { CANCEL_REQUEST_KEY, InterruptKind } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { erasedWriteOf } from "../../src/infrastructure/erasure-write.js";
import { openAmong } from "./support/open-roots.js";

vi.mock("../../src/app/ended-tree.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/app/ended-tree.js")>();
  return { ...original, assertUndoReadable: vi.fn(() => Promise.resolve()) };
});

// the record's own text is not these cases': only which root it is of
vi.mock("../../src/app/queued-record.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/app/queued-record.js")>();
  return {
    ...original,
    queuedTurnOf: vi.fn((_deps: unknown, root: { executionId: string }) =>
      Promise.resolve({ runId: root.executionId }),
    ),
  };
});

beforeEach(() => {
  vi.mocked(assertUndoReadable).mockClear();
});

const NOW = new Date("2026-01-05T09:00:00Z");

const rowOf = (
  executionId: string,
  over: Partial<QueuedRootExecution> = {},
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "th-1",
  workflow: "wf",
  start: "wf-start",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: NOW,
  ...over,
});

/** The rows a worker may still run. */
const OPEN: ReadonlySet<string> = new Set([
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
]);

const recordOf = (runId: string | null, status: string, over: Record<string, unknown> = {}) => ({
  id: `turn-${String(runId)}`,
  runId,
  status,
  workflow: "wf",
  tenantId: "default",
  threadId: "th-1",
  configVersion: "1.0.0",
  ...over,
});

/** What cancel and stop need: the records (by run id), the queue, the marks and the tree's keys. */
function rig(
  over: {
    rows?: QueuedRootExecution[];
    queue?: Record<string, QueuedRootExecution | undefined>;
    records?: ReturnType<typeof recordOf>[];
    after?: Record<string, string>;
    withdraws?: boolean;
    /** The refusal of a cancelled record's thread; an erased tree's when absent. */
    refusal?: Error;
    /** The record the append finds written by another (its status), instead of a refused thread. */
    found?: string;
  } = {},
) {
  const isAsked = (): boolean =>
    leases.requestCancel.mock.calls.length + leases.requestStop.mock.calls.length > 0;
  const byRun = new Map((over.records ?? []).map((record) => [record.runId, record]));
  const turns = {
    findOpenRootsByThread: vi.fn((_tenant: string, _thread: string) =>
      Promise.resolve(openAmong(over.records ?? [])),
    ),
    // read again once the request is written: `after` says what the record is by then
    findByTenantIdAndRunId: vi.fn((_tenant: string, runId: string) => {
      const found = byRun.get(runId);
      const after = found === undefined ? undefined : over.after?.[found.id];
      if (found === undefined || after === undefined || !isAsked()) return Promise.resolve(found);
      if (after === "gone") over.queue = {};
      return Promise.resolve(after === "gone" ? undefined : { ...found, status: after });
    }),
    completeIfStatus: vi.fn((..._call: unknown[]) => Promise.resolve(true)),
    // an erasure's phase 2 marked the tree erased: the thread of its cancelled record is refused
    createThread: vi.fn((thread: { tenantId: string; rootExecutionId?: string }) =>
      over.found === undefined
        ? Promise.reject(
            over.refusal ??
              erasedWriteOf(
                { tenantId: thread.tenantId, rootExecutionId: thread.rootExecutionId ?? "" },
                "createThread",
              ),
          )
        : Promise.resolve("th-1"),
    ),
    threadOwner: vi.fn(() => Promise.resolve({ owner: undefined })),
    appendIfRunAbsent: vi.fn((turn: { runId: string }) =>
      Promise.resolve({ turn: recordOf(turn.runId, over.found ?? "queued"), isNew: false }),
    ),
    byIds: vi.fn((ids: string[]) => {
      const found = (over.records ?? []).find((record) => record.id === ids[0]);
      return Promise.resolve(
        found === undefined || over.after?.[found.id] === "gone"
          ? []
          : [{ ...found, status: over.after?.[found.id] ?? found.status }],
      );
    }),
  };
  // `rows` wait at the first look and are withdrawn by it: a later look finds what `queue` holds
  const first = [...(over.rows ?? [])];
  const rootQueue = {
    findOpenByThread: vi.fn((..._roots: unknown[]) =>
      Promise.resolve([
        ...first.splice(0),
        ...Object.values(over.queue ?? {}).filter(
          (row) => row !== undefined && OPEN.has(row.status),
        ),
      ]),
    ),
    withdrawQueuedByExecutionId: vi.fn(() => Promise.resolve(over.withdraws ?? true)),
    findByTenantIdAndExecutionId: vi.fn((_tenant: string, executionId: string) =>
      Promise.resolve(over.queue?.[executionId]),
    ),
  };
  const leases = {
    requestCancel: vi.fn((..._call: unknown[]) => undefined),
    requestStop: vi.fn((..._call: unknown[]) => true),
    markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: false })),
    pauseOf: vi.fn(() => Promise.resolve({})),
  };
  const trees = {
    saveIfAbsentInTree: vi.fn((..._call: unknown[]) => undefined),
    deleteAllInTree: vi.fn((..._call: unknown[]) => undefined),
  };
  const parts = {
    deps: {
      turns,
      config: { name: "wf", version: "1.0.0" },
      steering: { seal: undefined },
    },
    rootQueue,
    clock: { now: () => NOW },
    leases,
    trees,
  };
  return { parts: parts as never, turns, rootQueue, leases, trees };
}

const thread = { tenantId: "default", threadId: "th-1", ownerId: undefined };

describe("#1614 AC4: one queued root withdrawn (an erasure's first phase)", () => {
  const tree = { tenantId: "default", rootExecutionId: "r-1" };

  it("AC4: a row that is not there, or not queued, is not withdrawn: false, nothing asked of the queue", async () => {
    const gone = rig({ queue: {} });
    const claimed = rig({
      queue: { "r-1": rowOf("r-1", { status: ExecutionRecordStatus.Running }) },
    });

    expect(await withdrawnRoot(gone.parts, tree, {})).toBe(false);
    expect(await withdrawnRoot(claimed.parts, tree, {})).toBe(false);

    expect(gone.rootQueue.withdrawQueuedByExecutionId).not.toHaveBeenCalled();
    expect(claimed.rootQueue.withdrawQueuedByExecutionId).not.toHaveBeenCalled();
  });

  it("AC4: a row a worker claimed first is not the caller's: false, its record untouched", async () => {
    const made = rig({
      queue: { "r-1": rowOf("r-1") },
      records: [recordOf("r-1", "queued")],
      withdraws: false,
    });

    expect(await withdrawnRoot(made.parts, tree, {})).toBe(false);

    expect(made.turns.createThread).not.toHaveBeenCalled();
    expect(made.turns.completeIfStatus).not.toHaveBeenCalled();
  });

  it("AC4: a withdrawn row ends its queued record cancelled, with the asker and the reason; a stop ends it stopped", async () => {
    const cancelled = rig({
      queue: { "r-1": rowOf("r-1") },
      records: [recordOf("r-1", "queued")],
    });
    const stopped = rig({
      queue: { "r-1": rowOf("r-1") },
      records: [recordOf("r-1", "queued")],
    });

    expect(await withdrawnRoot(cancelled.parts, tree, { ownerId: "o-1", reason: "why" })).toBe(
      true,
    );
    expect(
      await withdrawnRoot(stopped.parts, tree, {
        kind: InterruptKind.Stop,
        mode: InterruptMode.AfterStep,
      }),
    ).toBe(true);

    expect(cancelled.turns.completeIfStatus).toHaveBeenCalledWith(
      "turn-r-1",
      ExecutionRecordStatus.Queued,
      expect.objectContaining({ status: "cancelled", steps: [] }) as unknown,
      { reason: "why", actor: "o-1" },
    );
    expect(stopped.turns.completeIfStatus).toHaveBeenCalledWith(
      "turn-r-1",
      ExecutionRecordStatus.Queued,
      expect.objectContaining({ status: "stopped", stopReason: "the run was stopped" }) as unknown,
      {},
    );
    // no asker and no reason: the history row says neither, not even as an empty field
    expect(stopped.turns.completeIfStatus.mock.calls[0]?.[3]).toStrictEqual({});
    expect(Object.keys(cancelled.turns.completeIfStatus.mock.calls[0]?.[3] ?? {})).toEqual([
      "reason",
      "actor",
    ]);
  });
});

describe("PR review R7: a queued record whose row another withdrew and died", () => {
  const tree = { tenantId: "default", rootExecutionId: "r-1" };

  it.each([
    ["gone", undefined],
    ["a cancelled tombstone", ExecutionRecordStatus.Cancelled],
  ])(
    "R7: its row %s: the record is ended here, true, nothing asked of the queue",
    async (_what, status) => {
      const made = rig({
        queue: status === undefined ? {} : { "r-1": rowOf("r-1", { status, payload: null }) },
        records: [recordOf("r-1", "queued")],
      });

      expect(await withdrawnRoot(made.parts, tree, { ownerId: "o-1" })).toBe(true);

      expect(made.rootQueue.withdrawQueuedByExecutionId).not.toHaveBeenCalled();
      expect(made.turns.completeIfStatus).toHaveBeenCalledWith(
        "turn-r-1",
        ExecutionRecordStatus.Queued,
        expect.objectContaining({ status: "cancelled" }) as unknown,
        { actor: "o-1" },
      );
    },
  );

  it("R7: a record that is not queued any more is not the withdrawal's: false, untouched", async () => {
    const made = rig({ queue: {}, records: [recordOf("r-1", "running")] });

    expect(await withdrawnRoot(made.parts, tree, {})).toBe(false);
    expect(made.turns.completeIfStatus).not.toHaveBeenCalled();
  });
});

describe("#1614 AC4: the queued roots of a thread, cancelled or stopped", () => {
  it("AC4: a withdrawn row's record is ended once and counted; a queued record with no row is ended and counted; records of another workflow or with no run are left", async () => {
    const made = rig({
      rows: [rowOf("r-1")],
      queue: {},
      records: [
        recordOf("r-1", "queued"),
        recordOf("r-2", "queued"),
        recordOf("r-3", "queued", { workflow: "other" }),
        recordOf(null, "queued"),
        recordOf("r-4", "answered"),
      ],
    });

    const settled = await interruptedQueued(made.parts, thread, {});

    expect(settled).toEqual({ withdrawn: 2, requested: 0 });
    expect(made.turns.completeIfStatus.mock.calls.map(([id]) => id)).toEqual([
      "turn-r-1",
      "turn-r-2",
    ]);
    expect(made.turns.findOpenRootsByThread).toHaveBeenCalledWith("default", "th-1");
  });

  it("#1609: a queued record with no row left is ended however many newer records the thread has", async () => {
    const made = rig({
      queue: {},
      records: [
        recordOf("r-1", "queued"),
        ...Array.from({ length: 150 }, (_, at) => recordOf(`later-${String(at)}`, "answered")),
      ],
    });

    expect(await interruptedQueued(made.parts, thread, {})).toEqual({ withdrawn: 1, requested: 0 });
    expect(made.turns.completeIfStatus.mock.calls.map(([id]) => id)).toEqual(["turn-r-1"]);
  });

  it("AC4: a record whose row reads queued again is withdrawn now (review A4), one whose row ended is ended, a claimed row is asked", async () => {
    const made = rig({
      queue: {
        "r-1": rowOf("r-1"),
        "r-2": rowOf("r-2", { status: ExecutionRecordStatus.Answered }),
        "r-3": rowOf("r-3", { status: ExecutionRecordStatus.Running }),
      },
      records: [recordOf("r-1", "queued"), recordOf("r-2", "queued"), recordOf("r-3", "queued")],
    });

    const settled = await interruptedQueued(made.parts, thread, { ownerId: "o-1", reason: "why" });

    expect(settled).toEqual({ withdrawn: 2, requested: 1 });
    expect(made.rootQueue.withdrawQueuedByExecutionId.mock.calls).toEqual([["default", "r-1"]]);
    expect(made.turns.completeIfStatus.mock.calls.map(([id]) => id)).toEqual([
      "turn-r-1",
      "turn-r-2",
    ]);
    expect(made.leases.requestCancel).toHaveBeenCalledTimes(1);
    expect(made.leases.requestCancel).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "r-3" },
      expect.objectContaining({ actor: "o-1", reason: "why", threadId: "th-1" }) as unknown,
    );
    expect(made.trees.saveIfAbsentInTree).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "r-3" },
      CANCEL_REQUEST_KEY,
      { requestedAt: NOW.toISOString(), ownerId: "o-1", reason: "why" },
    );
  });

  it("F3: a withdrawn root whose tree an erasure marked since (phase 2) is ended by it: the cancel goes on with the others", async () => {
    const made = rig({
      rows: [rowOf("r-1"), rowOf("r-2")],
      records: [recordOf("r-2", "queued")],
    });

    const settled = await interruptedQueued(made.parts, thread, {});

    expect(settled).toEqual({ withdrawn: 2, requested: 0 });
    // refused before the withdrawal and again after it, for the erased root alone
    expect(made.turns.createThread.mock.calls.map(([one]) => one.rootExecutionId)).toEqual([
      "r-1",
      "r-1",
    ]);
    expect(made.turns.completeIfStatus.mock.calls.map(([id]) => id)).toEqual(["turn-r-2"]);
  });

  it("R8: a withdrawn root whose thread is another owner's is ended by it too: the cancel goes on with the others", async () => {
    const made = rig({
      rows: [rowOf("r-1"), rowOf("r-2")],
      records: [recordOf("r-2", "queued")],
      refusal: new ExecutionError.ThreadOwnerMismatch({
        message: "x",
        details: { thread: "th-1" },
      }),
    });

    expect(await interruptedQueued(made.parts, thread, {})).toEqual({ withdrawn: 2, requested: 0 });
    expect(made.turns.completeIfStatus.mock.calls.map(([id]) => id)).toEqual(["turn-r-2"]);
  });

  it("R4: a stalled claimer that wrote the queued record between the look and the append: that record is ended", async () => {
    const made = rig({ rows: [rowOf("r-1")], found: "queued" });

    expect(await interruptedQueued(made.parts, thread, {})).toEqual({ withdrawn: 1, requested: 0 });
    expect(made.turns.completeIfStatus).toHaveBeenCalledWith(
      "turn-r-1",
      ExecutionRecordStatus.Queued,
      expect.objectContaining({ status: "cancelled" }) as unknown,
      {},
    );
  });

  it("R8: any other failure of a withdrawn root's record is the cancel's: it rejects, to be asked again", async () => {
    const made = rig({ rows: [rowOf("r-1")], refusal: new Error("the store blinked") });

    await expect(interruptedQueued(made.parts, thread, {})).rejects.toThrow("the store blinked");
  });

  it("A4: a row that reads queued again and is claimed before the withdrawal is asked, as a claimed one: the worker reads the request", async () => {
    const made = rig({
      queue: { "r-1": rowOf("r-1") },
      records: [recordOf("r-1", "queued")],
      withdraws: false,
    });

    const settled = await interruptedQueued(made.parts, thread, {});

    expect(settled).toEqual({ withdrawn: 0, requested: 1 });
    expect(made.turns.completeIfStatus).not.toHaveBeenCalled();
    expect(made.leases.requestCancel).toHaveBeenCalledTimes(1);
  });

  it("AC4: a request with no asker is written for nobody; a stop is written as a stop with its mode", async () => {
    const cancelled = rig({
      queue: { "r-3": rowOf("r-3", { status: ExecutionRecordStatus.Running }) },
      records: [recordOf("r-3", "queued")],
    });
    const stopped = rig({
      queue: { "r-3": rowOf("r-3", { status: ExecutionRecordStatus.Running }) },
      records: [recordOf("r-3", "queued")],
    });

    await interruptedQueued(cancelled.parts, thread, {});
    await interruptedQueued(stopped.parts, thread, {
      kind: InterruptKind.Stop,
      mode: InterruptMode.Immediate,
    });

    expect(cancelled.trees.saveIfAbsentInTree.mock.calls[0]?.[2]).toEqual({
      requestedAt: NOW.toISOString(),
      ownerId: null,
      reason: undefined,
    });
    expect(cancelled.leases.requestStop).not.toHaveBeenCalled();
    expect(stopped.leases.requestStop).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "r-3" },
      InterruptMode.Immediate,
      expect.objectContaining({ trigger: "stop" }) as unknown,
    );
    expect(stopped.leases.requestCancel).not.toHaveBeenCalled();
  });

  it.each(["queued", "running", "paused"])(
    "AC4: a claimed root whose record is still %s after the request is asked",
    async (status) => {
      const made = rig({
        queue: { "r-3": rowOf("r-3", { status: ExecutionRecordStatus.Running }) },
        records: [recordOf("r-3", "queued")],
        after: { "turn-r-3": status },
      });

      expect(await interruptedQueued(made.parts, thread, {})).toEqual({
        withdrawn: 0,
        requested: 1,
      });
      expect(made.trees.deleteAllInTree).not.toHaveBeenCalled();
    },
  );

  it("AC4: a claimed root that ended meanwhile is not asked, and the request goes with the tree's keys", async () => {
    const made = rig({
      queue: { "r-3": rowOf("r-3", { status: ExecutionRecordStatus.Running }) },
      records: [recordOf("r-3", "queued")],
      after: { "turn-r-3": "answered" },
    });

    expect(await interruptedQueued(made.parts, thread, {})).toEqual({
      withdrawn: 0,
      requested: 0,
    });

    expect(made.trees.deleteAllInTree).toHaveBeenCalledWith({
      tenantId: "default",
      rootExecutionId: "r-3",
    });
  });
  it("AC4: a claimed root whose record is not to be read after the request is not asked either", async () => {
    const made = rig({
      queue: { "r-3": rowOf("r-3", { status: ExecutionRecordStatus.Running }) },
      records: [recordOf("r-3", "queued")],
      after: { "turn-r-3": "gone" },
    });

    expect(await interruptedQueued(made.parts, thread, {})).toEqual({
      withdrawn: 0,
      requested: 0,
    });

    expect(made.trees.deleteAllInTree).toHaveBeenCalled();
  });
});

describe("#1609: what a cancel says of a root a worker holds", () => {
  const RUNNING_ROW = { status: ExecutionRecordStatus.Running };

  it("gap 1: a claimed row with no record is asked; one whose row is over once it is asked is not counted, its request withdrawn", async () => {
    const claimed = rig({ queue: { "r-1": rowOf("r-1", RUNNING_ROW) } });
    const over = rig({ queue: { "r-1": rowOf("r-1", RUNNING_ROW) } });
    over.rootQueue.findByTenantIdAndExecutionId.mockResolvedValue(
      rowOf("r-1", { status: ExecutionRecordStatus.Failed }),
    );

    expect(await interruptedQueued(claimed.parts, thread, {})).toEqual({
      withdrawn: 0,
      requested: 1,
    });
    expect(claimed.trees.deleteAllInTree).not.toHaveBeenCalled();
    expect(await interruptedQueued(over.parts, thread, {})).toEqual({ withdrawn: 0, requested: 0 });
    expect(over.trees.deleteAllInTree).toHaveBeenCalledTimes(1);
  });

  it.each(["cancelled", "stopped"])(
    "a root that ended %s by the time the request is read back was reached: counted, its keys gone",
    async (status) => {
      const made = rig({
        queue: { "r-1": rowOf("r-1", RUNNING_ROW) },
        records: [recordOf("r-1", "queued")],
        after: { "turn-r-1": status },
      });

      expect(await interruptedQueued(made.parts, thread, {})).toEqual({
        withdrawn: 0,
        requested: 1,
      });
      expect(made.trees.deleteAllInTree).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["paused", "answered", "cancelled"])(
    "an open row whose record is %s is not the queue's to end: nothing written, not counted",
    async (status) => {
      const made = rig({
        queue: { "r-1": rowOf("r-1", RUNNING_ROW) },
        records: [recordOf("r-1", status)],
      });

      expect(await interruptedQueued(made.parts, thread, {})).toEqual({
        withdrawn: 0,
        requested: 0,
      });
      expect(made.leases.requestCancel).not.toHaveBeenCalled();
    },
  );

  it("a running root's undo must be readable before its request is written; the rows are asked for by the caller's owner and workflow", async () => {
    const running = {
      queue: { "r-1": rowOf("r-1", RUNNING_ROW) },
      records: [recordOf("r-1", "running")],
    };
    const blocked = rig(running);
    vi.mocked(assertUndoReadable).mockRejectedValueOnce(new Error("the undo cannot be read"));
    await expect(interruptedQueued(blocked.parts, thread, {})).rejects.toThrow("the undo cannot");
    expect(blocked.leases.requestCancel).not.toHaveBeenCalled();

    const readable = rig(running);
    expect(await interruptedQueued(readable.parts, thread, {})).toEqual({
      withdrawn: 0,
      requested: 1,
    });
    // whose rows they are is the store's statement: the call's own workflow and owner, an operator's any owner
    const operator = { ...thread, anyOwner: true as const };
    await interruptedQueued(readable.parts, operator, {});
    const mine = { ...thread, workflow: "wf" };
    expect(readable.rootQueue.findOpenByThread.mock.calls).toEqual([
      [mine],
      [mine],
      [{ ...mine, anyOwner: true }],
      [{ ...mine, anyOwner: true }],
    ]);
  });

  it.each([
    ["running", { withdrawn: 0, requested: 1 }, false],
    ["answered", { withdrawn: 0, requested: 0 }, false],
    ["cancelled", { withdrawn: 1, requested: 0 }, true],
  ] as const)(
    "gap 2: a withdrawn root whose record is %s when it is ended",
    async (status, settled, isWithdrawn) => {
      const over = { records: [recordOf("r-1", status)] };
      const byThread = rig({ ...over, rows: [rowOf("r-1")] });
      byThread.turns.completeIfStatus.mockResolvedValue(false);
      expect(await interruptedQueued(byThread.parts, thread, {})).toEqual(settled);

      const byId = rig({ ...over, queue: { "r-1": rowOf("r-1") } });
      byId.turns.completeIfStatus.mockResolvedValue(false);
      const tree = { tenantId: "default", rootExecutionId: "r-1" };
      expect(await withdrawnRoot(byId.parts, tree, {})).toBe(isWithdrawn);
    },
  );
});

describe("#1614 AC1: the running and paused roots of a thread, asked on an instance with no lease", () => {
  it("AC1: each running or paused root of this workflow gets the request: who asked, why, its run id; nothing else is asked", async () => {
    const made = rig({
      records: [
        recordOf("r-1", "running"),
        recordOf("r-2", "paused", { configVersion: null }),
        recordOf("r-3", "queued"),
        recordOf("r-4", "answered"),
        recordOf("r-5", "running", { workflow: "other" }),
        recordOf(null, "running"),
      ],
    });

    expect(await markedOnly(made.parts, thread, { ownerId: "o-1", reason: "why" })).toBe(true);

    expect(made.turns.findOpenRootsByThread).toHaveBeenCalledWith("default", "th-1");
    expect(made.leases.requestCancel.mock.calls.map(([tree]) => tree)).toEqual([
      { tenantId: "default", rootExecutionId: "r-1" },
      { tenantId: "default", rootExecutionId: "r-2" },
    ]);
    expect(made.leases.requestCancel.mock.calls[0]?.[1]).toMatchObject({
      actor: "o-1",
      reason: "why",
      threadId: "th-1",
    });
    expect(made.trees.saveIfAbsentInTree.mock.calls.map(([, key, value]) => [key, value])).toEqual([
      [CANCEL_REQUEST_KEY, { requestedAt: NOW.toISOString(), ownerId: "o-1", reason: "why" }],
      [CANCEL_REQUEST_KEY, { requestedAt: NOW.toISOString(), ownerId: "o-1", reason: "why" }],
    ]);
  });

  it("AC1: no root alive is no request, and the answer says so; a request with no asker is written for nobody", async () => {
    const none = rig({ records: [recordOf("r-1", "answered")] });
    const anon = rig({ records: [recordOf("r-1", "running")] });

    expect(await markedOnly(none.parts, thread, {})).toBe(false);
    expect(await markedOnly(anon.parts, thread, {})).toBe(true);

    expect(none.leases.requestCancel).not.toHaveBeenCalled();
    expect(anon.trees.saveIfAbsentInTree.mock.calls[0]?.[2]).toEqual({
      requestedAt: NOW.toISOString(),
      ownerId: null,
      reason: undefined,
    });
  });

  it("AC1: a stop is written as a stop with its mode, not as a cancel", async () => {
    const made = rig({ records: [recordOf("r-1", "running")] });

    await markedOnly(made.parts, thread, {
      kind: InterruptKind.Stop,
      mode: InterruptMode.AfterStep,
    });

    expect(made.leases.requestStop).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "r-1" },
      InterruptMode.AfterStep,
      expect.objectContaining({ trigger: "stop" }) as unknown,
    );
    expect(made.leases.requestCancel).not.toHaveBeenCalled();
  });

  it("AC1: each root asked is checked first — its undo must be readable, as of the version it started under — and a refusal writes nothing", async () => {
    const made = rig({
      records: [recordOf("r-1", "running"), recordOf("r-2", "paused", { configVersion: null })],
    });
    const command = { ownerId: "o-1" };

    await markedOnly(made.parts, thread, command);

    const checks = vi.mocked(assertUndoReadable).mock.calls;
    expect(checks.map(([, state]) => state)).toEqual([
      { runId: "r-1", threadId: "th-1", tenantId: "default", startedVersion: "1.0.0" },
      { runId: "r-2", threadId: "th-1", tenantId: "default", startedVersion: "1.0.0" },
    ]);
    expect(checks.every(([, , given]) => given === command)).toBe(true);

    const blocked = rig({ records: [recordOf("r-1", "running")] });
    vi.mocked(assertUndoReadable).mockRejectedValueOnce(new Error("the undo cannot be read"));
    await expect(markedOnly(blocked.parts, thread, {})).rejects.toThrow("the undo cannot be read");
    expect(blocked.leases.requestCancel).not.toHaveBeenCalled();
    expect(blocked.trees.saveIfAbsentInTree).not.toHaveBeenCalled();
  });

  it("AC1: a root started under another version is checked as of that version", async () => {
    const made = rig({ records: [recordOf("r-1", "running", { configVersion: "0.9.0" })] });

    await markedOnly(made.parts, thread, {});

    expect(vi.mocked(assertUndoReadable).mock.calls[0]?.[1]).toMatchObject({
      startedVersion: "0.9.0",
    });
  });
});
