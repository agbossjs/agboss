/**
 * #1614 AC3: the root claims of one instance, on fakes of the queue, the records and the log — what it claims and when,
 * what it says when a root cannot be run, and what it leaves to another instance.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedRootEnd } from "../../src/app/queued-root-end.js";
import type { RunQueuedRoot } from "../../src/app/run-queued-root.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { startRootWorkers, type RootWorkers } from "../../src/app/remote/root-workers.js";
import { RootHoldBack } from "../../src/app/remote/root-hold-back.js";
import { RootQueueWatch } from "../../src/app/remote/root-queue-watch.js";
import { requeuedStuckRoots, rootGivenBack } from "../../src/app/remote/root-stuck.js";
import { rootWorkersOf } from "../../src/application/root-worker-start.js";
import { stoppedTimersOf } from "../../src/application/stopped-timers.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds } from "../../src/units/index.js";

const T0 = new Date("2026-01-05T09:00:00Z");

const rowOf = (
  executionId: string,
  over: Partial<QueuedRootExecution> = {},
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: `thread-${executionId}`,
  workflow: "wf",
  start: "wf-start",
  status: ExecutionRecordStatus.Running,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: T0,
  claimedAt: T0,
  instanceId: "instance-1",
  ...over,
});

type Warning = readonly [code: string, text: string, subject: unknown];

/** The queue's `codecBlocked` mock, when a test gives it something to answer. */
const codecBlockedOf = (blocked: { count: number; rows: QueuedRootExecution[] } | undefined) =>
  blocked === undefined
    ? undefined
    : vi.fn((_codecs: unknown, _limit: number) => Promise.resolve(blocked));

const blockedOf = (blocked: { count: number; rows: QueuedRootExecution[] } | undefined) => {
  const codecBlocked = codecBlockedOf(blocked);
  return codecBlocked === undefined ? {} : { codecBlocked };
};

/** The payload codec a worker is given, when a test gives one. */
const codecOf = (codec: { knownIds: readonly string[]; unknownWait: number } | undefined) =>
  codec === undefined ? {} : { codec: codec as never };

/** The fakes of a worker: what the queue was asked, what it answers, what the log heard. */
function rig(
  over: {
    claims?: (QueuedRootExecution | Error)[];
    children?: () => Promise<{ queued: number }>;
    runner?: RunQueuedRoot;
    capacity?: { free: () => number };
    eligibility?: () => Promise<never>;
    watch?: (onQueued: () => void) => void;
    watchRejects?: boolean;
    codec?: { knownIds: readonly string[]; unknownWait: number };
    blocked?: { count: number; rows: QueuedRootExecution[] };
    waiting?: { queued: number; oldestQueuedAt: Date | undefined };
  } = {},
) {
  const clock = new VirtualClock();
  const warnings: Warning[] = [];
  const claims = [...(over.claims ?? [])];
  const codecBlocked = codecBlockedOf(over.blocked);
  const queue = {
    claimNextQueued: vi.fn((_eligibility?: unknown, _codecs?: unknown) => {
      const next = claims.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next);
    }),
    ...(codecBlocked === undefined ? {} : { codecBlocked }),
    countByStatus: vi.fn(() =>
      Promise.resolve(over.waiting ?? { queued: 0, oldestQueuedAt: undefined }),
    ),
    completeByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(true)),
    requeueIfClaimed: vi.fn(() => Promise.resolve(true)),
    completeIfClaimed: vi.fn(() => Promise.resolve(true)),
    findRunningByStatus: vi.fn(() => Promise.resolve({ items: [] as QueuedRootExecution[] })),
    findParked: vi.fn(() => Promise.resolve({ items: [] as QueuedRootExecution[] })),
    ...(over.watchRejects === true
      ? { watchQueued: vi.fn(() => Promise.reject(new Error("no watch"))) }
      : {}),
    ...(over.watch === undefined
      ? {}
      : {
          watchQueued: vi.fn((onQueued: () => void) => {
            over.watch?.(onQueued);
            return Promise.resolve({ close: () => Promise.resolve() });
          }),
        }),
  };
  const childQueue = {
    countByStatus: vi.fn(over.children ?? (() => Promise.resolve({ queued: 0 }))),
    hasClaimable: vi.fn(() => Promise.resolve(true)),
  };
  const ended: QueuedRootEnd = { kind: "ended", status: ExecutionRecordStatus.Answered };
  const runner = vi.fn(over.runner ?? (() => Promise.resolve(ended)));
  const capacity =
    over.capacity === undefined
      ? undefined
      : {
          maxConcurrentSteps: 1,
          busySlots: () => 0,
          waitingSteps: () => 0,
          freeSlots: over.capacity.free,
          holdsSlot: () => false,
        };
  const stopped = new AbortController();
  const workers = startRootWorkers({
    queue: queue as never,
    childQueue: childQueue as never,
    records: {
      findByTenantIdAndRunId: () => Promise.resolve(undefined),
      findByStatus: () => Promise.resolve({ items: [] }),
      completeIfStatus: () => Promise.resolve(false),
    },
    leases: {
      markedOf: () => Promise.resolve({ isCancelRequested: false }),
      tryHold: () => Promise.resolve(undefined),
    },
    clock,
    log: {
      info: () => undefined,
      warn: (code: string, text: string, subject?: unknown) => warnings.push([code, text, subject]),
      error: () => undefined,
    },
    capacity,
    interruption: stopped.signal,
    runners: new Map([["wf", runner as never]]),
    ...(over.eligibility === undefined ? {} : { eligibility: over.eligibility }),
    ...codecOf(over.codec),
  });
  return { clock, warnings, queue, childQueue, runner, workers, claims, codecBlocked };
}

let live: RootWorkers | undefined;
const started = (made: ReturnType<typeof rig>): ReturnType<typeof rig> => {
  live = made.workers;
  return made;
};
afterEach(async () => {
  await live?.stop();
  live = undefined;
});
beforeEach(() => {
  live = undefined;
});

/** One turn of the event loop: what a run that is not instant takes. */
const later = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Lets every promise a look began settle: a few turns of the event loop. */
const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

const claimed = (made: ReturnType<typeof rig>) => made.queue.claimNextQueued.mock.calls.length;

describe("#1614 AC3: what a root worker claims and runs", () => {
  it("AC3: claims a queued root, runs it by its workflow's runner and ends its row as the run ended", async () => {
    const made = started(rig({ claims: [rowOf("r-1")] }));

    await vi.waitFor(() => {
      expect(made.queue.completeByTenantIdAndExecutionId).toHaveBeenCalledWith(
        "default",
        "r-1",
        ExecutionRecordStatus.Answered,
      );
    });
    expect(made.runner).toHaveBeenCalledWith(expect.objectContaining({ executionId: "r-1" }));
  });

  it("AC3: passes what its build may claim to the queue's claim, and nothing when it has no filter", async () => {
    const filter = { buildSequence: 3, entries: [] };
    const filtered = started(rig({ eligibility: () => Promise.resolve(filter as never) }));
    await vi.waitFor(() => {
      expect(claimed(filtered)).toBeGreaterThan(0);
    });
    expect(filtered.queue.claimNextQueued).toHaveBeenCalledWith(filter, undefined, undefined);
    await filtered.workers.stop();
    live = undefined;

    const plain = started(rig());
    await vi.waitFor(() => {
      expect(claimed(plain)).toBeGreaterThan(0);
    });
    expect(plain.queue.claimNextQueued).toHaveBeenCalledWith(undefined, undefined, undefined);
  });

  it("AC3: with one free slot it claims one root at a time, and the next as soon as the first has ended", async () => {
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const ran: string[] = [];
    const made = started(
      rig({
        claims: [rowOf("r-1"), rowOf("r-2")],
        capacity: { free: () => 1 },
        runner: async (row) => {
          ran.push(row.executionId);
          if (row.executionId === "r-1") await gate;
          return { kind: "ended", status: ExecutionRecordStatus.Answered };
        },
      }),
    );

    await vi.waitFor(() => {
      expect(ran).toEqual(["r-1"]);
    });
    await made.clock.advance(seconds(1));
    expect(ran).toEqual(["r-1"]);
    finish();

    await vi.waitFor(() => {
      expect(ran).toEqual(["r-1", "r-2"]);
    });
  });

  it("AC3: a root that could not be run is told with its ids, the row stays running, and no look follows at once", async () => {
    const made = started(
      rig({
        claims: [rowOf("r-1"), rowOf("r-2")],
        capacity: { free: () => 1 },
        runner: async () => {
          await later();
          throw new Error("boom");
        },
      }),
    );

    await vi.waitFor(() => {
      expect(made.warnings).toHaveLength(1);
    });
    expect(made.warnings[0]).toEqual([
      "root-queue.run-failed",
      "root r-1 could not be run: Error: boom",
      { executionId: "r-1", tenantId: "default" },
    ]);
    expect(made.queue.completeByTenantIdAndExecutionId).not.toHaveBeenCalled();
    expect(made.queue.requeueIfClaimed).not.toHaveBeenCalled();
    await made.clock.advance(seconds(1));
    await flush();
    expect(made.runner).toHaveBeenCalledTimes(1);
    // the sweep is the next look: then the second root goes
    await made.clock.advance(seconds(30));
    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledTimes(2);
    });
  });

  it("AC3: stopping waits for the roots at work", async () => {
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const made = started(
      rig({
        claims: [rowOf("r-1")],
        runner: async () => {
          await gate;
          return { kind: "ended", status: ExecutionRecordStatus.Answered };
        },
      }),
    );
    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalled();
    });
    let isStopped = false;

    const stopping = made.workers.stop().then(() => {
      isStopped = true;
    });
    await made.clock.advance(seconds(1));

    expect(isStopped).toBe(false);
    finish();
    await stopping;
    expect(isStopped).toBe(true);
    expect(made.queue.completeByTenantIdAndExecutionId).toHaveBeenCalled();
  });
});

describe("#1614 AC3: the children come first", () => {
  it("AC3: no root is claimed while a child waits; one look again follows each second until none does", async () => {
    let waiting = 3;
    const made = started(
      rig({
        claims: [rowOf("r-1")],
        children: () => Promise.resolve({ queued: waiting }),
      }),
    );
    await vi.waitFor(() => {
      expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(1);
    });

    expect(claimed(made)).toBe(0);
    await made.clock.advance(seconds(1));
    await vi.waitFor(() => {
      expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(2);
    });
    expect(claimed(made)).toBe(0);
    await made.clock.advance(seconds(1));
    await vi.waitFor(() => {
      expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(3);
    });
    waiting = 0;
    await made.clock.advance(seconds(1));

    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledTimes(1);
    });
  });

  it("AC3: a child queue that cannot be read counts as no child waiting", async () => {
    const made = started(
      rig({ claims: [rowOf("r-1")], children: () => Promise.reject(new Error("down")) }),
    );

    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledTimes(1);
    });
  });

  it("AC3: a stopped worker looks no more after the child it yielded to is gone", async () => {
    const made = started(
      rig({ claims: [rowOf("r-1")], children: () => Promise.resolve({ queued: 1 }) }),
    );
    await vi.waitFor(() => {
      expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(1);
    });

    await made.workers.stop();
    live = undefined;
    await made.clock.advance(seconds(5));

    expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(1);
    expect(claimed(made)).toBe(0);
  });
});

describe("#1614 AC3: the wait for a child is one wait", () => {
  it("AC3: wake-ups while a child waits start no second wait: one look follows the second", async () => {
    let wake: () => void = () => undefined;
    const made = started(
      rig({
        claims: [rowOf("r-1")],
        children: () => Promise.resolve({ queued: 1 }),
        watch: (onQueued) => {
          wake = onQueued;
        },
      }),
    );
    await vi.waitFor(() => {
      expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(1);
    });

    wake();
    wake();
    await vi.waitFor(() => {
      expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(3);
    });
    await made.clock.advance(seconds(1));

    await vi.waitFor(() => {
      expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(4);
    });
    await made.clock.advance(ms(1));
    expect(made.childQueue.countByStatus).toHaveBeenCalledTimes(4);
  });
});

describe("#1614 AC3: the watch of the root queue", () => {
  it("AC3: a watch that does not open is told as the root queue's, and the worker goes on", async () => {
    const made = started(rig({ claims: [rowOf("r-1")], watchRejects: true }));

    await vi.waitFor(() => {
      expect(made.warnings).toHaveLength(1);
    });

    expect(made.warnings[0]).toEqual([
      "child-queue.watch-failed",
      "the root queue's watch did not open (work queued elsewhere is claimed at the sweep): Error: no watch",
      {},
    ]);
    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledTimes(1);
    });
  });
});

describe("#1614 AC3: a root this instance leaves to another", () => {
  it("AC3: a queue that cannot be read is told once per look and the worker goes on", async () => {
    const made = started(rig({ claims: [new Error("db down")] }));

    await vi.waitFor(() => {
      expect(made.warnings).toHaveLength(1);
    });

    expect(made.warnings[0]).toEqual([
      "root-queue.failed",
      "the root queue could not be read: Error: db down",
      {},
    ]);
  });

  const REFUSED = [
    {
      name: "of a workflow this instance does not have",
      row: rowOf("r-1", { workflow: "other" }),
      told: "other is not a workflow of this application: it is left to another one, and ends failed once it has waited 600 s in the queue",
    },
    {
      name: "whose payload does not open here",
      row: rowOf("r-1"),
      told: "the payload of root r-1 cannot be opened by this instance: it is left to another one, and ends failed once it has waited 600 s in the queue",
    },
  ];

  it.each(REFUSED)(
    "#1609: a root $name is held back for a growing pause, told once; the roots behind it run at once",
    async ({ row, told }) => {
      const made = started(
        rig({
          claims: [row, rowOf("r-2"), rowOf("r-3")],
          runner: ({ executionId }) =>
            Promise.resolve(
              executionId === "r-1"
                ? { kind: "unreadable" }
                : { kind: "ended", status: ExecutionRecordStatus.Answered },
            ),
        }),
      );
      await vi.waitFor(() => {
        expect(made.queue.completeByTenantIdAndExecutionId).toHaveBeenCalledTimes(2);
      });
      const requeued = () => made.queue.requeueIfClaimed.mock.calls.length;
      expect(requeued()).toBe(0);

      for (const [index, pause] of [1, 2, 4, 8, 16, 16].entries()) {
        await made.clock.advance(ms(pause * 1000 - 1));
        await flush();
        expect(requeued()).toBe(index);
        const asked = claimed(made);
        await made.clock.advance(ms(1));
        await flush();
        expect(requeued()).toBe(index + 1);
        // another instance may run it: its return asks for no look here, the next sweep makes one
        expect(claimed(made)).toBe(asked);
        made.claims.push(row);
        await made.clock.advance(ms(30_000 - pause * 1000));
        await flush();
        expect(made.claims).toHaveLength(0);
      }

      expect(made.queue.requeueIfClaimed).toHaveBeenLastCalledWith("default", "r-1", T0);
      expect(made.warnings).toEqual([
        ["root-queue.refused", told, { executionId: "r-1", tenantId: "default" }],
      ]);
    },
  );

  it("#1609: a root put back for another instance: the wake-ups of the next second make one look after it, not a longer wait", async () => {
    const made = started(
      rig({ claims: [rowOf("r-1")], runner: () => Promise.resolve({ kind: "unreadable" }) }),
    );
    // its return wakes this instance too, as a store's watch does
    made.queue.requeueIfClaimed.mockImplementation(() => {
      remoteChildSignals.rootQueued();
      return Promise.resolve(true);
    });
    await vi.waitFor(() => {
      expect(made.warnings).toHaveLength(1);
    });
    await flush();
    const asked = claimed(made);
    await made.clock.advance(seconds(1));
    await flush();
    expect(made.queue.requeueIfClaimed).toHaveBeenCalledTimes(1);
    await made.clock.advance(ms(999));
    remoteChildSignals.rootQueued();
    await flush();
    expect(claimed(made)).toBe(asked);

    await made.clock.advance(ms(1));
    await flush();
    expect(claimed(made)).toBe(asked + 1);
    // over: a wake-up makes a look at once again
    remoteChildSignals.rootQueued();
    await flush();
    expect(claimed(made)).toBe(asked + 2);
  });

  it("#1609: with 100 refused roots held back, the first to go back lets the claims go on at once", async () => {
    const claims = Array.from({ length: 110 }, (_none, index) => rowOf(`r-${String(index)}`));
    const made = started(rig({ claims, runner: () => Promise.resolve({ kind: "unreadable" }) }));
    await vi.waitFor(() => {
      expect(made.warnings.length).toBeGreaterThanOrEqual(100);
    });
    await flush();
    expect(made.claims.length).toBeGreaterThan(0);

    await made.clock.advance(seconds(1));
    await vi.waitFor(() => {
      expect(made.claims).toHaveLength(0);
    });
  });

  it("#1689: a root that ends with no record left to say why ends its row once, and the log says why", async () => {
    const status = ExecutionRecordStatus.Failed;
    const made = started(
      rig({
        claims: [rowOf("r-1")],
        runner: () => Promise.resolve({ kind: "ended", status, unrecorded: "its tree is erased" }),
      }),
    );

    await vi.waitFor(() => {
      expect(made.warnings).toEqual([
        [
          "root-queue.ended-unrun",
          "root r-1 was not run by this worker; it may have run before. Its row ended failed: its tree is erased",
          { executionId: "r-1", tenantId: "default" },
        ],
      ]);
    });
    expect(made.queue.completeByTenantIdAndExecutionId).toHaveBeenCalledExactlyOnceWith(
      "default",
      "r-1",
      status,
    );
    expect(made.queue.requeueIfClaimed).not.toHaveBeenCalled();
  });

  it("#1609: a root no store answered for is kept out of the queue for a growing pause, told at each try; the roots behind it run at once", async () => {
    const poison = () => rowOf("r-1");
    const made = started(
      rig({
        claims: [poison(), rowOf("r-2"), rowOf("r-3")],
        runner: (row) =>
          Promise.resolve(
            row.executionId === "r-1"
              ? { kind: "unstarted" }
              : { kind: "ended", status: ExecutionRecordStatus.Answered },
          ),
      }),
    );
    const requeued = () => made.queue.requeueIfClaimed.mock.calls.length;

    await vi.waitFor(() => {
      expect(made.queue.completeByTenantIdAndExecutionId).toHaveBeenCalledTimes(2);
    });
    expect(requeued()).toBe(0);
    const pauses = [1, 2, 4, 8, 16, 16];
    for (const [index, pause] of pauses.entries()) {
      await made.clock.advance(ms(pause * 1000 - 1));
      await flush();
      expect(requeued()).toBe(index);
      // the row is back in the queue: the look its return asks for claims it again
      made.claims.push(poison());
      await made.clock.advance(ms(1));
      await flush();
      expect(requeued()).toBe(index + 1);
    }

    expect(made.queue.requeueIfClaimed).toHaveBeenLastCalledWith("default", "r-1", T0);
    expect(made.warnings).toHaveLength(pauses.length + 1);
    expect(made.warnings[1]).toEqual([
      "root-queue.unstarted",
      "a store did not answer before root r-1 began (try 2): it is tried again in 2 s",
      { executionId: "r-1", tenantId: "default", attributes: { tries: 2, pauseMs: 2000 } },
    ]);
  });

  it("#1609: a stop puts a root held back into the queue at once; a store that refuses it is told", async () => {
    const made = started(
      rig({
        claims: [rowOf("r-1"), rowOf("r-2")],
        runner: () => Promise.resolve({ kind: "unstarted" }),
      }),
    );
    await vi.waitFor(() => {
      expect(made.warnings).toHaveLength(2);
    });
    made.queue.requeueIfClaimed.mockRejectedValueOnce(new Error("down"));

    await made.workers.stop();

    expect(made.queue.requeueIfClaimed).toHaveBeenCalledTimes(2);
    expect(made.warnings[2]?.slice(0, 2)).toEqual([
      "root-queue.run-failed",
      "root r-1 could not be put back: Error: down",
    ]);
  });

  it("#1609: with 100 roots held back the worker claims no more until one goes back", async () => {
    const claims = Array.from({ length: 110 }, (_none, index) => rowOf(`r-${String(index)}`));
    const made = started(rig({ claims, runner: () => Promise.resolve({ kind: "unstarted" }) }));
    await vi.waitFor(() => {
      expect(made.warnings.length).toBeGreaterThanOrEqual(100);
    });
    await flush();
    // the one that was already claimed when the hundredth was held back may be added
    expect([100, 101]).toContain(made.warnings.length);
    expect(made.claims).toHaveLength(110 - made.warnings.length);

    await made.clock.advance(seconds(1));
    await vi.waitFor(() => {
      expect(made.claims).toHaveLength(0);
    });
  });

  it("AC3: a root whose tree's lease is another's goes back without a word, and a look asked meanwhile waits a second", async () => {
    let wake: () => void = () => undefined;
    const made = started(
      rig({
        claims: [rowOf("r-1")],
        runner: async () => {
          await later();
          return { kind: "locked" };
        },
        watch: (onQueued) => {
          wake = onQueued;
        },
      }),
    );

    await vi.waitFor(() => {
      expect(made.queue.requeueIfClaimed).toHaveBeenCalledTimes(1);
    });
    expect(made.warnings).toEqual([]);
    const asked = claimed(made);
    made.claims.push(rowOf("r-2"));
    wake();
    await made.clock.advance(ms(seconds(1) - 1));
    await flush();
    expect(claimed(made)).toBe(asked);
    await made.clock.advance(ms(1));

    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledTimes(2);
    });
  });

  it("AC3: a root left to the recovery is neither ended nor put back", async () => {
    const made = started(rig({ claims: [rowOf("r-1")], runner: () => Promise.resolve(undefined) }));

    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledTimes(1);
    });
    await made.clock.advance(seconds(1));

    expect(made.queue.completeByTenantIdAndExecutionId).not.toHaveBeenCalled();
    expect(made.queue.requeueIfClaimed).not.toHaveBeenCalled();
    expect(made.warnings).toEqual([]);
  });

  it("AC3: a row with no claim time is not put back: there is no claim to give up", async () => {
    const made = started(
      rig({
        claims: [rowOf("r-1", { claimedAt: undefined })],
        runner: () => Promise.resolve({ kind: "locked" }),
      }),
    );

    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledTimes(1);
    });
    await made.clock.advance(seconds(1));

    expect(made.queue.requeueIfClaimed).not.toHaveBeenCalled();
  });
});

describe("#1614 AC3: the look at the running roots a worker left", () => {
  const records = (status: string | undefined) => ({
    findByTenantIdAndRunId: vi.fn(() =>
      Promise.resolve(status === undefined ? undefined : { status }),
    ),
  });

  function sweepOf(
    pages: { items: QueuedRootExecution[]; nextCursor?: string }[],
    status: string | undefined,
    clock = new VirtualClock(),
  ) {
    const queue = {
      findRunningByStatus: vi.fn((_limit: number, after?: string) =>
        Promise.resolve(pages[after === undefined ? 0 : 1] ?? { items: [] }),
      ),
      requeueIfClaimed: vi.fn(() => Promise.resolve(true)),
      completeIfClaimed: vi.fn(() => Promise.resolve(true)),
      findParked: vi.fn(() => Promise.resolve({ items: [] as QueuedRootExecution[] })),
    };
    const warn = vi.fn();
    const parts = {
      leases: {
        markedOf: () => Promise.resolve({ isCancelRequested: false }),
        tryHold: () => Promise.resolve(undefined),
      },
      queue: queue as never,
      records: records(status) as never,
      clock,
      log: { info: vi.fn(), warn, error: vi.fn() },
    };
    return { queue, warn, parts, clock };
  }

  it("AC3: a row claimed longer ago than the lease whose record never left queued goes back", async () => {
    const clock = new VirtualClock();
    await clock.advance(seconds(30));
    const { queue, parts } = sweepOf(
      [{ items: [rowOf("r-1", { claimedAt: T0 })] }],
      "queued",
      clock,
    );

    await requeuedStuckRoots(parts, new Set());

    expect(queue.requeueIfClaimed).toHaveBeenCalledWith("default", "r-1", T0);
  });

  it("AC3: a row claimed exactly one lease ago is settled, one claimed a millisecond later is not", async () => {
    const clock = new VirtualClock();
    await clock.advance(seconds(30));
    const settled = sweepOf([{ items: [rowOf("r-1", { claimedAt: T0 })] }], undefined, clock);
    const fresh = sweepOf(
      [{ items: [rowOf("r-2", { claimedAt: new Date(T0.getTime() + 1) })] }],
      undefined,
      clock,
    );

    await requeuedStuckRoots(settled.parts, new Set());
    await requeuedStuckRoots(fresh.parts, new Set());

    expect(settled.queue.requeueIfClaimed).toHaveBeenCalledTimes(1);
    expect(fresh.queue.requeueIfClaimed).not.toHaveBeenCalled();
  });

  it("AC3: a row at work in this instance, or with no claim time, is left alone", async () => {
    const clock = new VirtualClock();
    await clock.advance(seconds(60));
    const { queue, parts } = sweepOf(
      [{ items: [rowOf("r-1"), rowOf("r-2", { claimedAt: undefined })] }],
      "queued",
      clock,
    );

    await requeuedStuckRoots(parts, new Set(["default\u0000r-1"]));

    expect(parts.log.warn).not.toHaveBeenCalled();
    expect(queue.requeueIfClaimed).not.toHaveBeenCalled();
    expect(queue.completeIfClaimed).not.toHaveBeenCalled();
  });

  it("AC3: a row whose record is over is ended as the record says, one whose record runs is left", async () => {
    const clock = new VirtualClock();
    await clock.advance(seconds(60));
    const over = sweepOf([{ items: [rowOf("r-1")] }], "guarded", clock);
    const runs = sweepOf([{ items: [rowOf("r-1")] }], "running", clock);

    await requeuedStuckRoots(over.parts, new Set());
    await requeuedStuckRoots(runs.parts, new Set());

    expect(over.queue.completeIfClaimed).toHaveBeenCalledWith(
      "default",
      "r-1",
      T0,
      ExecutionRecordStatus.Answered,
    );
    expect(runs.queue.completeIfClaimed).not.toHaveBeenCalled();
    expect(runs.queue.requeueIfClaimed).not.toHaveBeenCalled();
  });

  it("AC3: every page of the running rows is looked at, by its cursor", async () => {
    const clock = new VirtualClock();
    await clock.advance(seconds(60));
    const { queue, parts } = sweepOf(
      [{ items: [rowOf("r-1")], nextCursor: "cursor-1" }, { items: [rowOf("r-2")] }],
      "queued",
      clock,
    );

    await requeuedStuckRoots(parts, new Set());

    expect(queue.findRunningByStatus).toHaveBeenCalledTimes(2);
    expect(queue.findRunningByStatus).toHaveBeenLastCalledWith(100, "cursor-1");
    expect(queue.requeueIfClaimed).toHaveBeenCalledTimes(2);
  });

  it("#1890: the parked roots are looked at whether the running ones could be read or not, and the other way round", async () => {
    const read = sweepOf([{ items: [] }], undefined);
    await requeuedStuckRoots(read.parts, new Set());
    expect(read.queue.findParked).toHaveBeenCalledTimes(1);
    expect(read.warn).not.toHaveBeenCalled();

    const unread = sweepOf([], undefined);
    unread.queue.findRunningByStatus.mockRejectedValueOnce(new Error("db down"));
    await requeuedStuckRoots(unread.parts, new Set());
    expect(unread.queue.findParked).toHaveBeenCalledTimes(1);

    const clock = new VirtualClock();
    await clock.advance(seconds(30));
    const stuck = sweepOf([{ items: [rowOf("r-1", { claimedAt: T0 })] }], "queued", clock);
    stuck.queue.findParked.mockRejectedValueOnce(new Error("db down"));
    await requeuedStuckRoots(stuck.parts, new Set());
    expect(stuck.queue.requeueIfClaimed).toHaveBeenCalledTimes(1);
    expect(stuck.warn).toHaveBeenCalledTimes(1);
  });

  it("AC3: a queue that cannot be read is told, and the sweep goes on", async () => {
    const warn = vi.fn();

    await requeuedStuckRoots(
      {
        queue: {
          findRunningByStatus: () => Promise.reject(new Error("db down")),
          findParked: () => Promise.resolve({ items: [] }),
        } as never,
        leases: {
          markedOf: () => Promise.resolve({ isCancelRequested: false }),
          tryHold: () => Promise.resolve(undefined),
        },
        records: records(undefined) as never,
        clock: new VirtualClock(),
        log: { info: vi.fn(), warn, error: vi.fn() },
      },
      new Set(),
    );

    expect(warn).toHaveBeenCalledWith(
      "root-queue.failed",
      "the running roots could not be read: Error: db down",
      {},
    );
  });
});

describe("#1614 AC1: the stop of the timers", () => {
  it("AC1: settles the notices, then retires the build; an instance with no build only stops", async () => {
    const order: string[] = [];
    const timers = { stop: () => Promise.resolve(void order.push("timers")) };
    const notices = { settled: () => Promise.resolve(void order.push("notices")) };
    const ownBuild = { retire: () => Promise.resolve(void order.push("retired")) };

    await stoppedTimersOf(timers as never, {
      ownBuild: ownBuild as never,
      notices: notices as never,
    })();
    await stoppedTimersOf(timers as never, { notices: notices as never })();

    expect(order).toEqual(["timers", "notices", "retired", "timers", "notices"]);
  });
});

describe("#1689: what a root worker skips for a codec it cannot read", () => {
  const WAIT = 600_000;
  const unread = (id: string) =>
    rowOf(id, {
      status: ExecutionRecordStatus.Queued,
      payloadCodec: "foreign-1",
      claimedAt: undefined,
      queuedAt: new Date(T0.getTime() - 5_000),
    });

  it("claims with the codecs it knows and the instant the wait ends: now less the wait", async () => {
    const made = started(rig({ codec: { knownIds: ["zstd", "gzip"], unknownWait: WAIT } }));

    await vi.waitFor(() => {
      expect(claimed(made)).toBeGreaterThan(0);
    });

    const [, codecs] = made.queue.claimNextQueued.mock.calls[0] ?? [];
    expect(codecs).toEqual({
      known: ["zstd", "gzip"],
      giveUpBefore: new Date(made.clock.now().getTime() - WAIT),
    });
  });

  it("passes no codecs without a codec, and asks the store for no skips", async () => {
    const made = started(rig({ blocked: { count: 1, rows: [unread("r-1")] } }));

    await vi.waitFor(() => {
      expect(claimed(made)).toBeGreaterThan(0);
    });

    expect(made.queue.claimNextQueued.mock.calls[0]?.[1]).toBeUndefined();
    // no codec, no codecs to claim with: the store is never asked what it skipped
    expect(made.codecBlocked?.mock.calls).toEqual([]);
    expect(made.warnings.filter(([code]) => code === "root-queue.codec-skipped")).toEqual([]);
  });

  it("tells every unread root a look passed over, with its codec, thread, how long it has waited and how many were skipped", async () => {
    const made = started(
      rig({
        codec: { knownIds: ["zstd"], unknownWait: WAIT },
        blocked: { count: 3, rows: [unread("r-1"), unread("r-2")] },
      }),
    );

    await vi.waitFor(() => {
      expect(made.warnings.filter(([code]) => code === "root-queue.codec-skipped")).toHaveLength(2);
    });

    const [first] = made.warnings.filter(([code]) => code === "root-queue.codec-skipped");
    expect(first?.[1]).toContain("r-1");
    expect(first?.[1]).toContain("foreign-1");
    expect(first?.[2]).toEqual({
      executionId: "r-1",
      tenantId: "default",
      attributes: { codec: "foreign-1", threadId: "thread-r-1", waitedMs: 5_000, skipped: 3 },
    });
  });

  it("tells nothing when nothing was skipped, and a store with no `codecBlocked` is no matter", async () => {
    const none = started(
      rig({ codec: { knownIds: ["zstd"], unknownWait: WAIT }, blocked: { count: 0, rows: [] } }),
    );
    await vi.waitFor(() => {
      expect(claimed(none)).toBeGreaterThan(0);
    });
    await flush();
    expect(none.warnings.filter(([code]) => code === "root-queue.codec-skipped")).toEqual([]);
    await none.workers.stop();

    const plain = started(rig({ codec: { knownIds: ["zstd"], unknownWait: WAIT } }));
    await vi.waitFor(() => {
      expect(claimed(plain)).toBeGreaterThan(0);
    });
    await flush();
    expect(plain.warnings.filter(([code]) => code === "root-queue.codec-skipped")).toEqual([]);
  });

  it("tells the skips only when the claim found nothing: a root it claimed is not the look's skip", async () => {
    const made = started(
      rig({
        claims: [rowOf("r-run")],
        codec: { knownIds: ["zstd"], unknownWait: WAIT },
        blocked: { count: 1, rows: [unread("r-1")] },
      }),
    );

    await vi.waitFor(() => {
      expect(
        made.warnings.filter(([code]) => code === "root-queue.codec-skipped").length,
      ).toBeGreaterThan(0);
    });

    // the first claim ran a root; the look went on, found nothing and then told what it passed over — once, not after the claim
    expect(made.runner).toHaveBeenCalledTimes(1);
    expect(made.codecBlocked?.mock.calls.length).toBe(claimed(made) - 1);
  });
});

describe("roots that wait for another build", () => {
  const waiting = { queued: 2, oldestQueuedAt: new Date("2025-12-31T00:00:00Z") };
  const filter = () => Promise.resolve({ buildSequence: 3, entries: [] } as never);
  const told = (made: ReturnType<typeof rig>) =>
    made.warnings.filter(([code]) => code === "root-queue.build-blocked");
  /** The looks of the sweep over two minutes. */
  const twoMinutes = async (made: ReturnType<typeof rig>): Promise<void> => {
    for (let elapsed = 0; elapsed < 120; elapsed += 5) await made.clock.advance(seconds(5));
  };

  it("tells of them when the claim keeps finding none its build may start", async () => {
    const made = started(rig({ eligibility: filter, waiting }));
    await twoMinutes(made);

    expect(told(made)).toHaveLength(1);
    expect(told(made)[0]?.[2]).toMatchObject({ attributes: { blocked: 2 } });
  });

  it("leaves out those it passed over for their codec", async () => {
    const made = started(
      rig({
        eligibility: filter,
        waiting,
        codec: { knownIds: ["zstd"], unknownWait: 600_000 },
        blocked: { count: 2, rows: [rowOf("r-1", { payloadCodec: "foreign-1" })] },
      }),
    );
    await twoMinutes(made);

    expect(told(made)).toEqual([]);
  });

  it("never asks with no filter of a build: the claim leaves nothing to another one", async () => {
    const made = started(rig({ waiting }));
    await twoMinutes(made);

    expect(made.queue.countByStatus).not.toHaveBeenCalled();
    expect(claimed(made)).toBeGreaterThan(0);
  });
});

describe("#1865: a root queued in this process", () => {
  it("wakes the claims at once with the clock standing still, on a store with no watch", async () => {
    const made = started(rig());
    await flush();
    const before = claimed(made);
    made.claims.push(rowOf("r-own"));

    remoteChildSignals.rootQueued();

    await vi.waitFor(() => {
      expect(made.runner).toHaveBeenCalledWith(expect.objectContaining({ executionId: "r-own" }));
    });
    expect(before).toBeGreaterThan(0);
  });

  it("wakes nobody once the workers are stopped", async () => {
    const made = rig();
    await flush();
    await made.workers.stop();
    const before = claimed(made);

    remoteChildSignals.rootQueued();
    await flush();

    expect(claimed(made)).toBe(before);
  });
});

describe("#1865: a claim is nobody's call", () => {
  /** Two roots, the first queued within a request, the second outside it while the first runs; what each claim and run saw. */
  async function seenBy(
    wakes: (made: ReturnType<typeof rig>) => void,
    over: Parameters<typeof rig>[0],
  ) {
    const request = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const ends: (() => void)[] = [];
    const made = started(
      rig({
        ...over,
        runner: () =>
          new Promise((resolve) => {
            seen.push(request.getStore());
            ends.push(() => {
              resolve({ kind: "ended", status: ExecutionRecordStatus.Answered });
            });
          }),
      }),
    );
    await flush();
    const asked: (string | undefined)[] = [];
    made.queue.claimNextQueued.mockImplementation(() => {
      asked.push(request.getStore());
      return Promise.resolve(made.claims.shift() as QueuedRootExecution | undefined);
    });

    request.run("the request of tenant a", () => {
      made.claims.push(rowOf("r-a", { tenantId: "a" }));
      wakes(made);
    });
    await vi.waitFor(() => {
      expect(ends).toHaveLength(1);
    });
    made.claims.push(rowOf("r-b", { tenantId: "b" }));
    ends[0]?.();
    await vi.waitFor(() => {
      expect(ends).toHaveLength(2);
    });
    ends[1]?.();
    await flush();
    return { seen, asked };
  }

  it("the roots and the queue's calls get nothing of the call that queued one: no trace, no lease, no tenant", async () => {
    const { seen, asked } = await seenBy(() => {
      remoteChildSignals.rootQueued();
    }, {});

    expect(seen).toEqual([undefined, undefined]);
    expect(asked.filter((one) => one !== undefined)).toEqual([]);
  });

  it("nor of the call in which the store's watch told it", async () => {
    const told: (() => void)[] = [];
    const { seen, asked } = await seenBy(() => told[0]?.(), {
      watch: (onQueued) => told.push(onQueued),
    });

    expect(seen).toEqual([undefined, undefined]);
    expect(asked.filter((one) => one !== undefined)).toEqual([]);
  });
});

describe("#1865: a stop while a claim is under way", () => {
  /** The next claim, answered by the test. */
  const heldClaim = (made: ReturnType<typeof rig>) => {
    const answers: ((row: QueuedRootExecution | undefined) => void)[] = [];
    made.queue.claimNextQueued.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    );
    return answers;
  };
  const stoppedOf = (made: ReturnType<typeof rig>) => {
    const state = { isOver: false };
    const over = made.workers.stop().then(() => {
      state.isOver = true;
    });
    return { state, over };
  };

  it("waits for it and gives the root back without running it", async () => {
    const made = rig();
    await flush();
    const answers = heldClaim(made);
    remoteChildSignals.rootQueued();
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });

    const onQueued = vi.fn();
    const unsub = remoteChildSignals.onRootQueued(onQueued);
    const { state, over } = stoppedOf(made);
    await flush();
    expect(state.isOver).toBe(false);
    answers[0]?.(rowOf("r-late"));
    await over;
    unsub();

    expect(made.queue.requeueIfClaimed.mock.calls).toEqual([["default", "r-late", T0]]);
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(made.runner).not.toHaveBeenCalled();
  });

  it("says that a root it could not give back waits for a sweep, and stops all the same", async () => {
    const made = rig();
    await flush();
    const answers = heldClaim(made);
    made.queue.requeueIfClaimed.mockRejectedValueOnce(new Error("the store is gone"));
    remoteChildSignals.rootQueued();
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });

    const { over } = stoppedOf(made);
    answers[0]?.(rowOf("r-late"));
    await over;

    expect(made.warnings).toStrictEqual([
      [
        "root-queue.failed",
        "root r-late, claimed during the stop, could not be put back: Error: the store is gone",
        { executionId: "r-late", tenantId: "default" },
      ],
    ]);
    expect(made.runner).not.toHaveBeenCalled();
  });

  it("claims nothing when the stop came while it asked for waiting children", async () => {
    const children: ((counts: { queued: number }) => void)[] = [];
    const made = rig({
      children: () =>
        new Promise((resolve) => {
          children.push(resolve);
        }),
    });
    await vi.waitFor(() => {
      expect(children).toHaveLength(1);
    });

    const { over } = stoppedOf(made);
    children[0]?.({ queued: 0 });
    await over;

    expect(claimed(made)).toBe(0);
  });
});

describe("#1609, #1665, #1865: hold-back, watch, shadow stuck, and worker start guards", () => {
  it("RootHoldBack tracks keys, aborts heldRoots signal, forgets tries, skips requeue without claimedAt, and awaits settled", async () => {
    const clock = new VirtualClock();
    const stopped = new AbortController();
    const requeueIfClaimed = vi.fn(() => Promise.resolve(true));
    const heldSignals: AbortSignal[] = [];
    const warnings: Warning[] = [];
    const hb = new RootHoldBack(
      {
        queue: { requeueIfClaimed },
        clock,
        log: {
          info: () => undefined,
          warn: (code, text, subject) => warnings.push([code, text, subject]),
          error: () => undefined,
        },
        heldRoots: {
          hold: (signal) => {
            heldSignals.push(signal);
            return () => undefined;
          },
        },
      },
      stopped.signal,
      () => undefined,
    );

    hb.hold(rowOf("r-1"), { kind: "unstarted" });
    expect([...hb.and(["other"])].sort()).toStrictEqual(["default\u0000r-1", "other"]);
    expect(heldSignals[0]?.aborted).toBe(false);
    await clock.advance(seconds(1));
    await hb.settled();
    expect(heldSignals[0]?.aborted).toBe(true);
    expect(requeueIfClaimed).toHaveBeenCalledTimes(1);

    // forget resets retry counter to 1s
    hb.forget("default\u0000r-1");
    hb.hold(rowOf("r-1"), { kind: "unstarted" });
    expect(warnings[1]?.[2]).toMatchObject({ attributes: { tries: 1, pauseMs: 1000 } });
    await clock.advance(seconds(1));
    await hb.settled();

    // missing claimedAt does not call requeueIfClaimed
    hb.hold(rowOf("r-no-claim", { claimedAt: undefined }), { kind: "unstarted" });
    await clock.advance(seconds(1));
    await hb.settled();
    expect(requeueIfClaimed).toHaveBeenCalledTimes(2);

    // requeue failure logs executionId and tenantId
    requeueIfClaimed.mockRejectedValueOnce(new Error("boom"));
    hb.hold(rowOf("r-fail"), { kind: "unstarted" });
    await clock.advance(seconds(1));
    await hb.settled();
    expect(warnings.at(-1)).toStrictEqual([
      "root-queue.run-failed",
      "root r-fail could not be put back: Error: boom",
      { executionId: "r-fail", tenantId: "default" },
    ]);

    // settled() waits until an in-flight requeue completes
    let releaseRequeue: (() => void) | undefined;
    requeueIfClaimed.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          releaseRequeue = () => {
            resolve(true);
          };
        }),
    );
    hb.hold(rowOf("r-wait"), { kind: "unstarted" });
    await clock.advance(seconds(1));
    let isSettled = false;
    const settling = hb.settled().then(() => {
      isSettled = true;
    });
    await flush();
    expect(isSettled).toBe(false);
    releaseRequeue?.();
    await settling;
    expect(isSettled).toBe(true);
  });

  it("RootQueueWatch.close unsubscribes from in-process rootQueued signals", async () => {
    const onQueued = vi.fn();
    const watch = new RootQueueWatch(
      { watchQueued: () => Promise.resolve({ close: () => Promise.resolve() }) },
      onQueued,
      { info: () => undefined, warn: () => undefined, error: () => undefined },
    );
    remoteChildSignals.rootQueued();
    expect(onQueued).toHaveBeenCalledTimes(1);
    await watch.close();
    remoteChildSignals.rootQueued();
    expect(onQueued).toHaveBeenCalledTimes(1);
  });

  it("requeuedStuckRoots fails dead shadow roots and releases the probe lease; skips held shadows", async () => {
    const clock = new VirtualClock();
    await clock.advance(seconds(60));
    const release = vi.fn(() => Promise.resolve());
    const tryHold = vi.fn((tree: { rootExecutionId: string }) =>
      Promise.resolve(tree.rootExecutionId === "dead-shadow" ? { release } : undefined),
    );
    const completeIfClaimed = vi.fn(() => Promise.resolve(true));
    const shadowRows = [
      rowOf("dead-shadow", { isShadowDryRun: true, claimedAt: T0 }),
      rowOf("live-shadow", { isShadowDryRun: true, claimedAt: T0 }),
    ];

    await requeuedStuckRoots(
      {
        queue: {
          findRunningByStatus: () => Promise.resolve({ items: shadowRows }),
          findParked: () => Promise.resolve({ items: [] }),
          completeIfClaimed,
          requeueIfClaimed: vi.fn(() => Promise.resolve(true)),
        } as never,
        records: { findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)) },
        leases: {
          markedOf: () => Promise.resolve({ isCancelRequested: false }),
          tryHold,
        } as never,
        clock,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      },
      new Set(),
    );

    expect(tryHold).toHaveBeenCalledTimes(2);
    expect(completeIfClaimed).toHaveBeenCalledExactlyOnceWith(
      "default",
      "dead-shadow",
      T0,
      ExecutionRecordStatus.Failed,
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("rootGivenBack returns early without claimedAt", async () => {
    const requeueIfClaimed = vi.fn(() => Promise.resolve(true));
    await rootGivenBack(
      {
        queue: { requeueIfClaimed } as never,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      },
      rowOf("r-1", { claimedAt: undefined }),
    );
    expect(requeueIfClaimed).not.toHaveBeenCalled();
  });

  it("rootWorkersOf returns a no-op handle for isolated children or empty workflows", async () => {
    const noneEmpty = rootWorkersOf([], {} as never, new AbortController().signal);
    expect(noneEmpty.startFailure()).toBeUndefined();
    await noneEmpty.stop();

    const noneIso = rootWorkersOf(
      [{} as never],
      { isolated: { child: { executionId: "c-1" } } } as never,
      new AbortController().signal,
    );
    expect(noneIso.startFailure()).toBeUndefined();
    await noneIso.stop();
  });

  it("handles left, forget after unstarted, fairness callbacks, and onLeft on failure vs stop", async () => {
    const clock = new VirtualClock();
    let onFreed: (() => void) | undefined;
    const putBack = vi.fn();
    const onLeft = vi.fn(() => Promise.resolve());
    const warnings: Warning[] = [];
    const claims: QueuedRootExecution[] = [rowOf("r-left")];
    const queue = {
      claimNextQueued: vi.fn(() => Promise.resolve(claims.shift())),
      countByStatus: vi.fn(() => Promise.resolve({ queued: 0, oldestQueuedAt: undefined })),
      completeByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(true)),
      requeueIfClaimed: vi.fn(() => Promise.resolve(true)),
      completeIfClaimed: vi.fn(() => Promise.resolve(true)),
      findRunningByStatus: vi.fn(() => Promise.resolve({ items: [] })),
      findParked: vi.fn(() => Promise.resolve({ items: [] })),
    };
    const outcomes: (QueuedRootEnd | Error)[] = [
      { kind: "left" },
      { kind: "unstarted" },
      { kind: "ended", status: ExecutionRecordStatus.Answered },
      { kind: "unstarted" },
      new Error("runner boom"),
    ];
    const workers = startRootWorkers({
      queue: queue as never,
      childQueue: { countByStatus: () => Promise.resolve({ queued: 0 }) } as never,
      records: {
        findByTenantIdAndRunId: () => Promise.resolve(undefined),
        findByStatus: () => Promise.resolve({ items: [] }),
        completeIfStatus: () => Promise.resolve(false),
      },
      leases: {
        markedOf: () => Promise.resolve({ isCancelRequested: false }),
        tryHold: () => Promise.resolve(undefined),
      },
      clock,
      log: {
        info: () => undefined,
        warn: (code, text, subject) => warnings.push([code, text, subject]),
        error: () => undefined,
      },
      interruption: new AbortController().signal,
      runners: new Map([
        [
          "wf",
          () => {
            const next = outcomes.shift();
            if (next instanceof Error) return Promise.reject(next);
            return Promise.resolve(next);
          },
        ],
      ]),
      onLeft,
      fairness: {
        claimed: (_q: string, claim: () => unknown) => claim(),
        skippedWhileWaiting: () => Promise.resolve(false),
        whenPlaceFreed: (fn: () => void) => {
          onFreed = fn;
          return () => undefined;
        },
        entered: () => undefined,
        putBack,
        left: () => undefined,
      } as never,
    });
    live = workers;

    await vi.waitFor(() => {
      expect(putBack).toHaveBeenCalledWith(
        "root",
        expect.objectContaining({ executionId: "r-left" }),
      );
    });
    expect(queue.requeueIfClaimed).toHaveBeenCalledWith("default", "r-left", T0);

    // whenPlaceFreed triggers a look that claims r-1 (unstarted #1 -> ended -> unstarted #1 again)
    claims.push(rowOf("r-1"));
    onFreed?.();
    await vi.waitFor(() => {
      expect(warnings.some(([c]) => c === "root-queue.unstarted")).toBe(true);
    });
    await clock.advance(seconds(1));
    await vi.waitFor(() => {
      expect(queue.requeueIfClaimed).toHaveBeenCalledTimes(2);
    });
    claims.push(rowOf("r-1"));
    onFreed?.();
    await vi.waitFor(() => {
      expect(queue.completeByTenantIdAndExecutionId).toHaveBeenCalledTimes(1);
    });
    claims.push(rowOf("r-1"));
    onFreed?.();
    await vi.waitFor(() => {
      expect(warnings.filter(([c]) => c === "root-queue.unstarted")).toHaveLength(2);
    });
    expect(warnings.filter(([c]) => c === "root-queue.unstarted")[1]?.[2]).toMatchObject({
      attributes: { tries: 1 },
    });
    await clock.advance(seconds(1));
    await vi.waitFor(() => {
      expect(queue.requeueIfClaimed).toHaveBeenCalledTimes(3);
    });

    // runner error while running calls onLeft with Failed
    claims.push(rowOf("r-err"));
    onFreed?.();
    await vi.waitFor(() => {
      expect(onLeft).toHaveBeenCalledWith(
        expect.objectContaining({ executionId: "r-err" }),
        "failed",
      );
    });

    await workers.stop();
    live = undefined;
  });

  it("does not call onLeft when a runner rejects after stop", async () => {
    let rejectRun: ((err: Error) => void) | undefined;
    const onLeft = vi.fn(() => Promise.resolve());
    const made = rig();
    await made.workers.stop();
    const workers = startRootWorkers({
      queue: made.queue as never,
      childQueue: made.childQueue as never,
      records: {
        findByTenantIdAndRunId: () => Promise.resolve(undefined),
        findByStatus: () => Promise.resolve({ items: [] }),
        completeIfStatus: () => Promise.resolve(false),
      },
      leases: {
        markedOf: () => Promise.resolve({ isCancelRequested: false }),
        tryHold: () => Promise.resolve(undefined),
      },
      clock: made.clock,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      interruption: new AbortController().signal,
      runners: new Map([
        [
          "wf",
          () =>
            new Promise<QueuedRootEnd>((_res, rej) => {
              rejectRun = rej;
            }),
        ],
      ]),
      onLeft,
    });
    made.claims.push(rowOf("r-stop-2"));
    remoteChildSignals.rootQueued();
    await vi.waitFor(() => {
      expect(rejectRun).toBeDefined();
    });
    const stopping = workers.stop();
    rejectRun?.(new Error("late failure"));
    await stopping;
    expect(onLeft).not.toHaveBeenCalled();
  });
});
