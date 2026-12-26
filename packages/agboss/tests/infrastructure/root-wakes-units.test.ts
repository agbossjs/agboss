/**
 * #1614: the wake-up of one tree on the instance that recorded its answer (`root-wakes.ts`): continued once as the sweep would,
 * looked at once more a second later when its lease was held, and left to the sweep after that. One wake-up a tree, a bounded
 * number of looks, and a tree there is no room for is kept until there is.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  RootWakes,
  WAKE_RECHECK,
  WAKE_SPREAD,
  type RootWakeSources,
  type StartedRecovery,
} from "../../src/infrastructure/root-wakes.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { Turn } from "../../src/turns/index.js";
import { ms, seconds } from "../../src/units/index.js";
import { MAX_WAKES } from "../../src/infrastructure/wake-queue.js";

const ROOT = { tenantId: "acme", rootExecutionId: "run-1" };
const OTHER = { tenantId: "acme", rootExecutionId: "run-2" };

/** The status of the root's record as the store has it now; `undefined`: no record. */
let status: string | undefined;
let stopping: AbortController;
let clock: VirtualClock;
let sleep: MockInstance<VirtualClock["sleep"]>;
const recover = vi.fn<(record: Turn) => StartedRecovery | undefined>();
const wakeAnswered = vi.fn<(record: Turn) => Promise<boolean>>();
const report = vi.fn();
const find = vi.fn<(tenantId: string, runId: string) => Promise<Turn | undefined>>();

/** A recovery that leaves the root's record at `after`; not `isTaken`: another held the lease. */
const recovering =
  (after: string, { isTaken = true, isJoined = false } = {}) =>
  (): StartedRecovery => {
    status = after;
    const done = Promise.resolve();
    return { settled: done, done, isTaken: () => isTaken, isJoined };
  };

/** Recoveries that hold until `end`; `take`: the tree's lease is held from then on. */
function holding() {
  const started: string[] = [];
  const takes = new Map<string, () => void>();
  const ends = new Map<string, () => void>();
  const recoverHeld = ({ runId }: Turn): StartedRecovery => {
    const id = runId ?? "";
    let isTaken = false;
    started.push(id);
    const settled = new Promise<void>((resolve) => {
      takes.set(id, () => {
        isTaken = true;
        resolve();
      });
    });
    const done = new Promise<void>((resolve) => ends.set(id, resolve));
    return {
      settled: Promise.race([settled, done]),
      done,
      isTaken: () => isTaken,
      isJoined: false,
    };
  };
  return {
    started,
    recoverHeld,
    take: (id: string) => takes.get(id)?.(),
    end: (id: string) => ends.get(id)?.(),
    endAll: () => {
      for (const end of ends.values()) end();
    },
  };
}

const rootOf = (id: string) => ({ tenantId: "acme", rootExecutionId: id });

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((next) => setImmediate(next));
};

const wakesWith = (more: Partial<RootWakeSources> = {}): RootWakes =>
  new RootWakes({
    records: { findByTenantIdAndRunId: find },
    clock,
    stopped: stopping.signal,
    wakes: new Map([["review-workflow", wakeAnswered]]),
    room: () => Number.POSITIVE_INFINITY,
    atOnce: 10,
    random: () => 0,
    recover,
    report,
    ...more,
  });

beforeEach(() => {
  status = "running";
  stopping = new AbortController();
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  sleep = vi.spyOn(clock, "sleep");
  recover.mockReset().mockImplementation(recovering("answered"));
  wakeAnswered.mockReset().mockResolvedValue(false);
  report.mockReset();
  find
    .mockReset()
    .mockImplementation((tenantId, runId) =>
      Promise.resolve(
        status === undefined
          ? undefined
          : ({ id: "turn-1", tenantId, runId, workflow: "review-workflow", status } as Turn),
      ),
    );
});

afterEach(() => {
  stopping.abort();
});

/** Advances past the one more look and waits for the wake-ups to end. */
async function afterRecheck(wakes: RootWakes): Promise<void> {
  await clock.advance(WAKE_RECHECK);
  await wakes.settled();
}

describe("RootWakes", () => {
  it("continues the named tree of the named tenant once, and ends when it is no longer running", async () => {
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await wakes.settled();

    expect(recover).toHaveBeenCalledOnce();
    expect(recover.mock.calls[0]?.[0]).toMatchObject({ tenantId: "acme", runId: "run-1" });
    expect(wakeAnswered).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it.each([undefined, "answered", "failed", "cancelled"])(
    "leaves a tree whose record is %s alone",
    async (ended) => {
      status = ended;
      const wakes = wakesWith();

      wakes.wake(ROOT);
      await wakes.settled();

      expect(recover).not.toHaveBeenCalled();
      expect(find).toHaveBeenCalledOnce();
      expect(report).not.toHaveBeenCalled();
    },
  );

  it("marks a root that rests beside the answer running, then continues it", async () => {
    status = "paused";
    wakeAnswered.mockImplementation(() => {
      status = "running";
      return Promise.resolve(true);
    });
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await wakes.settled();

    expect(wakeAnswered).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledOnce();
    expect(recover.mock.calls[0]?.[0]).toMatchObject({ status: "running" });
  });

  it("looks once more after a second when its holder still had the lease, then leaves it to the sweep", async () => {
    recover.mockImplementation(recovering("running", { isTaken: false }));
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledOnce();
    });
    expect(recover).toHaveBeenCalledOnce();
    await afterRecheck(wakes);
    await clock.advance(seconds(29));
    await settle();

    expect(recover).toHaveBeenCalledTimes(2);
  });

  it("looks again at once when it joined a recovery that may have looked before the answer", async () => {
    recover.mockImplementationOnce(recovering("running", { isJoined: true }));
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await wakes.settled();

    expect(recover).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("another application's record is left alone", async () => {
    recover.mockReturnValue(undefined);
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await wakes.settled();

    expect(recover).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("looks once more at a resting root whose lease was held, and continues it then", async () => {
    status = "paused";
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledOnce();
    });
    expect(recover).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledOnce();
    status = "running";
    await afterRecheck(wakes);

    expect(recover).toHaveBeenCalledOnce();
  });

  it("leaves a resting root alone without reporting when wakes map or entry is missing", async () => {
    status = "paused";
    const noMap = wakesWith({ wakes: undefined });
    noMap.wake(ROOT);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledTimes(1);
    });
    const noEntry = wakesWith({ wakes: new Map() });
    noEntry.wake(OTHER);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledTimes(2);
    });
    expect(report).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    stopping.abort();
    await noMap.settled();
    await noEntry.settled();
  });

  it("a stop ends the wait for the second look, and nothing is continued after it", async () => {
    recover.mockImplementation(recovering("running", { isTaken: false }));
    const wakes = wakesWith();
    wakes.wake(ROOT);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledOnce();
    });

    stopping.abort();
    await wakes.settled();
    wakes.wake(OTHER);
    wakes.hear({ tenantId: "acme", rootExecutionId: "run-3" });
    await wakes.settled();

    expect(recover).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledOnce();
    expect(find).not.toHaveBeenCalledWith("acme", "run-2");
    expect(find).not.toHaveBeenCalledWith("acme", "run-3");
  });

  it("a stop while the record is read starts no recovery", async () => {
    const wakes = wakesWith();

    wakes.wake(ROOT);
    stopping.abort();
    await wakes.settled();

    expect(recover).not.toHaveBeenCalled();
  });

  it("a store that fails is told with the tree it was for, and is no failure of the caller", async () => {
    const down = new Error("the store is down");
    find.mockRejectedValue(down);
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await wakes.settled();

    expect(report).toHaveBeenCalledExactlyOnceWith(ROOT, down);
  });

  it("settled waits for the recovery at work", async () => {
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    recover.mockImplementation(() => {
      status = "answered";
      return { settled: gate, done: gate, isTaken: () => true, isJoined: false };
    });
    const wakes = wakesWith();
    wakes.wake(ROOT);
    let isSettled = false;
    const settled = wakes.settled().then(() => {
      isSettled = true;
    });
    await vi.waitFor(() => {
      expect(recover).toHaveBeenCalledOnce();
    });
    expect(isSettled).toBe(false);

    open();
    await settled;

    expect(isSettled).toBe(true);
  });
});

describe("a tree the store told every worker of", () => {
  it("is looked at after a random moment, not before", async () => {
    const wakes = wakesWith({ random: () => 0.5 });

    wakes.hear(ROOT);
    await clock.advance(ms(WAKE_SPREAD / 2 - 1));
    await settle();
    expect(find).not.toHaveBeenCalled();
    await clock.advance(ms(1));
    await wakes.settled();

    expect(recover).toHaveBeenCalledOnce();
  });

  it("told of by its own store and by itself, an answer is looked at once, at once", async () => {
    const wakes = wakesWith({ random: () => 0.5 });

    wakes.hear(ROOT);
    wakes.wake(ROOT);
    wakes.hear(ROOT);
    await settle();
    expect(recover).toHaveBeenCalledOnce();
    await clock.advance(seconds(2));
    await wakes.settled();

    expect(recover).toHaveBeenCalledOnce();
    // the signal that came during the look asks for one more: the record has ended, and nothing is tried for
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("another answer to it during its recovery is looked for when that one ends", async () => {
    const trees = holding();
    recover.mockImplementation(trees.recoverHeld);
    const wakes = wakesWith();
    wakes.wake(ROOT);
    await settle();
    trees.take("run-1");

    wakes.hear(ROOT);
    await settle();
    expect(trees.started).toEqual(["run-1"]);
    trees.end("run-1");
    await settle();

    expect(trees.started).toEqual(["run-1", "run-1"]);
    trees.take("run-1");
    trees.end("run-1");
    await wakes.settled();
  });

  it("the trees are taken in the order the worker draws, its own answers first", async () => {
    const trees = holding();
    recover.mockImplementation(trees.recoverHeld);
    let room = 0;
    const wakes = wakesWith({ random: () => 0.99, room: () => room - trees.started.length });
    for (const id of ["a", "b", "c"]) wakes.hear(rootOf(id));
    await clock.advance(WAKE_SPREAD);
    wakes.wake(rootOf("own-1"));
    wakes.wake(rootOf("own-2"));

    room = 5;
    wakes.look();
    await settle();

    expect(trees.started).toEqual(["own-1", "own-2", "c", "b", "a"]);
    trees.endAll();
    stopping.abort();
    await wakes.settled();
  });
});

describe("the bounds of the wake-ups", () => {
  it("tries for `atOnce` trees at a time; one whose lease is taken leaves its place to the next", async () => {
    const trees = holding();
    recover.mockImplementation(trees.recoverHeld);
    const wakes = wakesWith({ atOnce: 2 });
    for (const id of ["a", "b", "c", "d"]) wakes.wake(rootOf(id));
    await settle();
    expect(trees.started).toEqual(["a", "b"]);
    expect(find).toHaveBeenCalledTimes(2);

    trees.take("a");
    await settle();
    expect(trees.started).toEqual(["a", "b", "c"]);
    // one that lost the lease leaves its place too
    trees.end("b");
    await settle();
    expect(trees.started).toEqual(["a", "b", "c", "d"]);

    stopping.abort();
    trees.endAll();
    await wakes.settled();
  });

  it("reads nothing while there is no room, and asks for room every second", async () => {
    let room = 0;
    const wakes = wakesWith({ room: () => room });

    wakes.wake(ROOT);
    await clock.advance(seconds(10));
    expect(find).not.toHaveBeenCalled();
    room = 1;
    await clock.advance(WAKE_RECHECK);
    await wakes.settled();

    expect(recover).toHaveBeenCalledOnce();
  });

  it("reads no more records than there is room for", async () => {
    const wakes = wakesWith({ room: () => 3 });
    find.mockReturnValue(new Promise(() => undefined));

    for (let at = 0; at < 9; at += 1) wakes.wake(rootOf(String(at)));
    await settle();

    expect(find).toHaveBeenCalledTimes(3);
  });

  it("a slot taken while the record was read: the tree is not tried for, and waits for the next", async () => {
    let room = 1;
    const wakes = wakesWith({ room: () => room });
    wakes.wake(ROOT);
    room = 0;
    await settle();
    expect(recover).not.toHaveBeenCalled();

    room = 1;
    wakes.look();
    await settle();

    expect(recover).toHaveBeenCalledOnce();
  });

  it("keeps a bounded number of trees; one more is the sweep's, until one of them is over", async () => {
    let room = 0;
    const wakes = wakesWith({ room: () => room, atOnce: 1 });
    for (let at = 0; at < MAX_WAKES; at += 1) wakes.wake(rootOf(String(at)));
    wakes.wake(rootOf("one-more"));

    room = 1;
    recover.mockImplementation(recovering("running"));
    wakes.look();
    await vi.waitFor(() => {
      expect(find).toHaveBeenCalledTimes(MAX_WAKES);
    });
    await settle();
    expect(find).not.toHaveBeenCalledWith("acme", "one-more");
    wakes.wake(rootOf("one-more"));
    await settle();

    expect(find).toHaveBeenCalledWith("acme", "one-more");
  });

  it("the trees at work are none of the bounded ones: an instance that runs many still hears the next", async () => {
    const trees = holding();
    recover.mockImplementation(trees.recoverHeld);
    const wakes = wakesWith({ atOnce: MAX_WAKES });
    for (let at = 0; at < MAX_WAKES; at += 1) wakes.wake(rootOf(String(at)));
    await settle();
    for (let at = 0; at < MAX_WAKES; at += 1) trees.take(String(at));

    wakes.wake(rootOf("one-more"));
    await settle();

    expect(trees.started).toContain("one-more");
    stopping.abort();
    trees.endAll();
    await wakes.settled();
  });

  it("removes a finished entry so a later wake of the same tree runs again", async () => {
    const wakes = wakesWith();
    wakes.wake(ROOT);
    await wakes.settled();
    status = "running";

    wakes.wake(ROOT);
    await wakes.settled();

    expect(find).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenCalledTimes(2);
  });

  it("does not decrement active looks below zero when leave runs both early and at end", async () => {
    const trees = holding();
    recover.mockImplementation(trees.recoverHeld);
    const wakes = wakesWith({ atOnce: 2 });
    for (const id of ["a", "b"]) wakes.wake(rootOf(id));
    await settle();
    trees.take("a");
    trees.take("b");
    trees.end("a");
    trees.end("b");
    await wakes.settled();

    const resolvers: (() => void)[] = [];
    find.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => {
            resolve(undefined);
          });
        }),
    );
    for (const id of ["c", "d", "e", "f"]) wakes.wake(rootOf(id));
    await settle();

    expect(find).toHaveBeenCalledTimes(4);
    stopping.abort();
    for (const resolve of resolvers) resolve();
    await wakes.settled();
  });

  it("releases its reading slot as soon as recovery starts so the next tree can begin", async () => {
    const trees = holding();
    recover.mockImplementation(trees.recoverHeld);
    const wakes = wakesWith({ atOnce: 2, room: () => 2 - trees.started.length });
    wakes.wake(rootOf("a"));
    await settle();
    expect(trees.started).toEqual(["a"]);

    wakes.wake(rootOf("b"));
    await settle();
    expect(trees.started).toEqual(["a", "b"]);

    stopping.abort();
    trees.endAll();
    await wakes.settled();
  });

  it("settled waits for a pending room-recheck sleep", async () => {
    let releaseRecheck = (): void => undefined;
    sleep.mockImplementationOnce(() => new Promise((resolve) => (releaseRecheck = resolve)));
    const wakes = wakesWith({ room: () => 0 });
    wakes.wake(ROOT);
    let isSettled = false;
    const done = wakes.settled().then(() => {
      isSettled = true;
    });
    await settle();
    expect(isSettled).toBe(false);
    stopping.abort();
    releaseRecheck();
    await done;
    expect(isSettled).toBe(true);
  });

  it("settled waits for a pending hear-spread sleep", async () => {
    let releaseHear = (): void => undefined;
    sleep.mockImplementationOnce(() => new Promise((resolve) => (releaseHear = resolve)));
    find.mockResolvedValue(undefined);
    const wakes = wakesWith({ room: () => 1 });
    wakes.hear(OTHER);
    let isSettled = false;
    const done = wakes.settled().then(() => {
      isSettled = true;
    });
    await settle();
    expect(isSettled).toBe(false);
    releaseHear();
    await done;
    expect(isSettled).toBe(true);
  });
});
