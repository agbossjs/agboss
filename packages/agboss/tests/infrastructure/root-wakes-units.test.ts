/**
 * #1614: the wake-up of one tree on the instance that recorded its answer (`root-wakes.ts`): continued once as the sweep would,
 * looked at once more a second later when it could not be, and left to the sweep after that.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  RootWakes,
  WAKE_RECHECK,
  type RootWakeSources,
  type StartedRecovery,
} from "../../src/infrastructure/root-wakes.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { Turn } from "../../src/turns/index.js";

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

/** A recovery that leaves the root's record at `after`. */
const recovering =
  (after: string, isJoined = false) =>
  (): StartedRecovery => {
    status = after;
    return { done: Promise.resolve(), isJoined };
  };

const wakesWith = (more: Partial<RootWakeSources> = {}): RootWakes =>
  new RootWakes({
    records: { findByTenantIdAndRunId: find },
    clock,
    stopped: stopping.signal,
    wakes: new Map([["review-workflow", wakeAnswered]]),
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

  it.each([
    ["its holder still had the lease", recovering("running")],
    ["no step slot was free", () => undefined],
    ["it joined a recovery that may have looked before the answer", recovering("paused", true)],
  ])("looks once more after a second when %s, then leaves it to the sweep", async (_why, first) => {
    recover.mockImplementation(first);
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledOnce();
    });
    expect(recover).toHaveBeenCalledOnce();
    status = "running";
    await afterRecheck(wakes);

    expect(recover).toHaveBeenCalledTimes(2);
  });

  it("looks once more at a resting root whose lease was held, and continues it then", async () => {
    status = "paused";
    const wakes = wakesWith();

    wakes.wake(ROOT);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledOnce();
    });
    expect(recover).not.toHaveBeenCalled();
    status = "running";
    await afterRecheck(wakes);

    expect(recover).toHaveBeenCalledOnce();
  });

  it("a stop ends the wait for the second look, and nothing is continued after it", async () => {
    recover.mockImplementation(recovering("running"));
    const wakes = wakesWith();
    wakes.wake(ROOT);
    await vi.waitFor(() => {
      expect(sleep).toHaveBeenCalledOnce();
    });

    stopping.abort();
    await wakes.settled();
    wakes.wake(OTHER);
    await wakes.settled();

    expect(recover).toHaveBeenCalledOnce();
    expect(find).not.toHaveBeenCalledWith("acme", "run-2");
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
      return { done: gate, isJoined: false };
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
