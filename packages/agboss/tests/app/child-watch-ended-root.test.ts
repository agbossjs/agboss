/**
 * #1892: a child on another instance outlived its root when the root's instance died between the root's terminal record and the
 * removal of its children: no cancel request, a `Running` row, so every look said "still wanted". The watch asks the root's
 * record too, and a child whose tree nobody can read is handed over once as long as a lease has passed.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionPausedError } from "../../src/app/lease-stopped.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { CANCEL_REQUEST_KEY, InterruptKind } from "../../src/app/interrupt-requests.js";
import { stopIfRootEnded, watchRunningChild } from "../../src/app/remote/child-watch.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { VirtualClock } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";

const ROW = queuedChild("child-1", {
  status: ExecutionRecordStatus.Running,
  claimedAt: new Date(0),
});
const DOWN = new Error("the store is down");
const never = (): Promise<never> => new Promise<never>(() => undefined);

function setup(rootStatus: ExecutionRecordStatus | undefined) {
  const clock = new VirtualClock();
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const read = {
    row: vi.fn((): Promise<unknown> => Promise.resolve(ROW)),
    root: vi.fn((_tenantId: string, _runId: string): Promise<unknown> =>
      Promise.resolve(rootStatus === undefined ? undefined : { status: rootStatus }),
    ),
    marks: vi.fn((): Promise<unknown> => Promise.resolve({})),
  };
  const parts = {
    clock,
    trees,
    queue: { findByTenantIdAndExecutionId: read.row as never },
    records: { findByTenantIdAndRunId: read.root as never },
    leases: { pauseOf: read.marks as never },
  };
  const stop = new AbortController();
  const lease = { stopAfterStep: vi.fn() };
  const watch = watchRunningChild(parts, ROW, stop, lease);
  const end = async (): Promise<void> => {
    stop.abort();
    await watch;
  };
  /** Time as it goes: a jump of a minute is an instance frozen for a minute. */
  const elapse = async (duration: number): Promise<void> => {
    for (let second = 0; second < duration; second += 1) await clock.advance(seconds(1));
  };
  return { clock, elapse, trees, read, stop, lease, watch, end };
}

describe("#1892: a claimed child asks its root's record", () => {
  it.each([
    ExecutionRecordStatus.Answered,
    ExecutionRecordStatus.Failed,
    ExecutionRecordStatus.Guarded,
    ExecutionRecordStatus.Stopped,
    ExecutionRecordStatus.Cancelled,
  ])(
    "a root that is %s, its child's row still running: stopped at the next look",
    async (ended) => {
      const { elapse, read, stop, watch } = setup(ended);

      await elapse(10);
      await watch;

      expect(stop.signal.reason).toBeInstanceOf(ExecutionCancelledError);
      expect(read.root).toHaveBeenCalledWith("default", "root-1");
    },
  );

  it.each([
    ExecutionRecordStatus.Queued,
    ExecutionRecordStatus.Running,
    ExecutionRecordStatus.Paused,
    undefined,
  ])("a root that is %s is not over: a minute of looks leaves the child at work", async (alive) => {
    const { elapse, stop, lease, end } = setup(alive);

    await elapse(60);

    expect(stop.signal.aborted).toBe(false);
    expect(lease.stopAfterStep).not.toHaveBeenCalled();
    await end();
  });

  it("a stop after the step whose root ended meanwhile aborts the step in flight", async () => {
    const { elapse, trees, stop, lease, watch, read } = setup(ExecutionRecordStatus.Running);
    const tree = { tenantId: "default", rootExecutionId: "root-1" };
    const request = { kind: InterruptKind.Stop, mode: InterruptMode.AfterStep };
    await trees.saveIfAbsentInTree(tree, CANCEL_REQUEST_KEY, request);
    await elapse(10);
    expect(lease.stopAfterStep).toHaveBeenCalledOnce();
    expect(stop.signal.aborted).toBe(false);

    read.root.mockResolvedValue({ status: ExecutionRecordStatus.Stopped });
    await elapse(10);
    await watch;

    expect(stop.signal.aborted).toBe(true);
  });
});

describe("#1892: a child whose tree cannot be read", () => {
  it.each(["row", "root", "marks"] as const)(
    "a %s read that fails once, or twice in a row, stops nothing; one that fails for a lease hands the child over",
    async (which) => {
      const { elapse, read, stop, watch } = setup(ExecutionRecordStatus.Running);
      read[which].mockRejectedValueOnce(DOWN).mockRejectedValueOnce(DOWN);
      await elapse(60);
      expect(stop.signal.aborted).toBe(false);

      // the look at 60 s was whole: 29 s of trust from there
      read[which].mockRejectedValue(DOWN);
      await elapse(28);
      expect(stop.signal.aborted).toBe(false);
      await elapse(1);
      await watch;

      // handed over, not ended: its row stays running for a worker that can read the tree
      expect(stop.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
    },
  );

  it("the request that cannot be read counts as a failed look", async () => {
    const { elapse, trees, stop, watch } = setup(ExecutionRecordStatus.Running);
    vi.spyOn(trees, "findByIdInTree").mockRejectedValue(DOWN);

    await elapse(29);
    await watch;

    expect(stop.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
  });

  it("a store that throws at once, instead of rejecting, is one more failed look: the watch itself never rejects", async () => {
    const { elapse, read, stop, watch } = setup(ExecutionRecordStatus.Running);
    const busy = (): never => {
      throw DOWN;
    };
    read.row.mockImplementationOnce(busy);
    read.root.mockImplementationOnce(busy);
    read.marks.mockImplementationOnce(busy);
    await elapse(60);
    expect(stop.signal.aborted).toBe(false);

    read.root.mockImplementation(busy);
    await elapse(29);
    await watch;

    expect(stop.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
  });

  it("a store that holds a look for ever does not hold the child", async () => {
    const { elapse, read, stop, watch } = setup(ExecutionRecordStatus.Running);
    read.root.mockImplementation(never);

    await elapse(28);
    expect(stop.signal.aborted).toBe(false);
    await elapse(1);
    await watch;

    expect(stop.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
  });

  it("what one store says is acted on while another is down", async () => {
    const { elapse, read, stop, watch } = setup(ExecutionRecordStatus.Running);
    read.row.mockRejectedValue(DOWN);
    read.root.mockRejectedValue(DOWN);
    read.marks.mockResolvedValue({ pause: { mode: InterruptMode.Immediate } });

    await elapse(10);
    await watch;

    expect(stop.signal.reason).toBeInstanceOf(ExecutionPausedError);
  });

  it("a child that ends while its tree is read is not stopped again", async () => {
    const { elapse, read, stop, watch } = setup(ExecutionRecordStatus.Running);
    read.root.mockImplementation(never);
    await elapse(10);
    const ended = new Error("the child ended");

    stop.abort(ended);
    await watch;

    expect(stop.signal.reason).toBe(ended);
  });

  it.each([
    [ExecutionRecordStatus.Running, false],
    [ExecutionRecordStatus.Failed, true],
  ])(
    "an instance frozen for five minutes looks once before it gives the child up: root %s, stopped %s",
    async (status, isStopped) => {
      const { clock, stop, end } = setup(status);

      await clock.advance(seconds(300));

      expect(stop.signal.aborted).toBe(isStopped);
      expect(stop.signal.reason instanceof ExecutionLeaseLostError).toBe(false);
      await end();
    },
  );

  it("an instance frozen past the trust whose one look fails hands the child over", async () => {
    const { clock, read, stop, watch } = setup(ExecutionRecordStatus.Running);
    read.root.mockRejectedValue(DOWN);

    await clock.advance(seconds(300));
    await watch;

    expect(stop.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
  });
});

describe("#1892: a child claimed after its root ended", () => {
  const startOf = async (read: () => Promise<unknown>, waited = seconds(0)) => {
    const clock = new VirtualClock();
    const stop = new AbortController();
    const records = { findByTenantIdAndRunId: read as never };
    const done = stopIfRootEnded({ clock, records }, ROW, stop);
    await clock.advance(waited);
    await done;
    return stop.signal;
  };

  it("an ended root stops it before its first step", async () => {
    const signal = await startOf(() => Promise.resolve({ status: ExecutionRecordStatus.Failed }));

    expect(signal.reason).toBeInstanceOf(ExecutionCancelledError);
  });

  it.each([
    ["a paused root", () => Promise.resolve({ status: ExecutionRecordStatus.Paused })],
    ["a root with no record here", () => Promise.resolve(undefined)],
    ["a read that fails", () => Promise.reject(DOWN)],
  ])("%s: it starts", async (_name, read) => {
    expect((await startOf(read)).aborted).toBe(false);
  });

  it("a store that does not answer holds the start for 5 s at most", async () => {
    expect((await startOf(never, seconds(5))).aborted).toBe(false);
  });
});
