/**
 * #1492: the poll look of the pause timers on its own — a sweep of due polls with a keyset cursor (as the expiry and
 * reminder looks, #1070, #1072, #1092): each started once and not awaited, at most `POLL_IN_FLIGHT` in flight (a sweep cut
 * short goes on from where it stopped), a pause nobody here can poll (another application's tree, a workflow with no poll)
 * is passed and never hides the ones behind it, one that fails is told and the others go on, a stop ends the look between two
 * pauses and a failure cut by a stop is not told.
 */
import { describe, expect, it, vi } from "vitest";
import {
  POLL_IN_FLIGHT,
  POLL_PAGE,
  PollLook,
  pollLookOf,
  type PollSources,
} from "../../src/application/pause-poll-look.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { asFixture } from "../helpers/as-fixture.js";

const AT = "2026-01-01T00:00:00.000Z";
const minute = (n: number): Date => new Date(Date.parse(AT) - 3_600_000 + n * 60_000);

interface Due {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly pauseId: string;
  readonly nextPollAt: Date;
}

const due = (tenantId: string, rootExecutionId: string, pauseId: string, n = 0): Due => ({
  tenantId,
  rootExecutionId,
  pauseId,
  nextPollAt: minute(n),
});

interface After {
  at: Date;
  tenantId: string;
  pauseId: string;
}

/** The store's due scan: ascending by (nextPollAt, tenant, id), only past `after`. */
function scanOf(pauses: readonly Due[]) {
  return vi.fn((_at: Date, limit: number, after?: After) => {
    const sorted = [...pauses].sort(
      (a, b) =>
        a.nextPollAt.getTime() - b.nextPollAt.getTime() ||
        a.tenantId.localeCompare(b.tenantId) ||
        a.pauseId.localeCompare(b.pauseId),
    );
    const past =
      after === undefined
        ? sorted
        : sorted.filter(
            (pause) =>
              (pause.nextPollAt.getTime() - after.at.getTime() ||
                pause.tenantId.localeCompare(after.tenantId) ||
                pause.pauseId.localeCompare(after.pauseId)) > 0,
          );
    return Promise.resolve(past.slice(0, limit));
  });
}

type PollCall = readonly [pause: Due, signal: AbortSignal, onClaimed: () => void];

function look(
  pauses: readonly Due[],
  poll: (pause: Due, signal: AbortSignal, onClaimed: () => void) => Promise<void> = (
    _pause,
    _signal,
    onClaimed,
  ) => {
    onClaimed();
    return Promise.resolve();
  },
  extra: { signal?: AbortSignal } = {},
) {
  const find = scanOf(pauses);
  const polled = vi.fn((...call: PollCall) => poll(...call));
  const warn = vi.fn();
  const records = {
    findByTenantIdAndRunId: vi.fn((tenantId: string, runId: string) =>
      Promise.resolve(
        runId === "orphan"
          ? undefined
          : {
              tenantId,
              runId,
              workflow: runId.startsWith("foreign") ? "other-workflow" : "desk-workflow",
            },
      ),
    ),
  };
  const signal = extra.signal ?? new AbortController().signal;
  const sources = {
    pauses: { findDuePolls: find },
    records,
    polls: new Map([["desk-workflow", polled]]),
    clock: { now: () => new Date(AT) },
    log: { warn },
    signal,
  };
  const instance = new PollLook(asFixture<PollSources>(sources));
  return { instance, find, polled, warn, records, signal };
}

const polledIds = (polled: { mock: { calls: readonly (readonly unknown[])[] } }): unknown[] =>
  polled.mock.calls.map((call) => (call[0] as Due).pauseId);

describe("#1492: the poll look", () => {
  it("reads a page of due polls at the clock's now, from the start", async () => {
    const { instance, find } = look([]);

    await instance.run();

    expect(find).toHaveBeenCalledWith(new Date(AT), POLL_PAGE, undefined);
    expect([POLL_PAGE, POLL_IN_FLIGHT]).toEqual([50, 20]);
  });

  it("polls each due pause once, by the workflow of its tree, with the stop's signal", async () => {
    const { instance, polled, signal } = look([
      due("acme", "root-1", "p-1", 1),
      due("globex", "root-2", "p-2", 2),
    ]);

    await instance.run();
    await instance.settled();

    expect(polledIds(polled)).toEqual(["p-1", "p-2"]);
    expect(polled.mock.calls.map((call) => call[1])).toEqual([signal, signal]);
  });

  it("passes a pause of another application's tree, one with no record, and goes on to the ones behind them", async () => {
    const { instance, polled, records, warn } = look([
      due("acme", "foreign-1", "p-1", 1),
      due("acme", "orphan", "p-2", 2),
      due("acme", "root-3", "p-3", 3),
    ]);

    await instance.run();
    await instance.settled();

    expect(polledIds(polled)).toEqual(["p-3"]);
    expect(records.findByTenantIdAndRunId).toHaveBeenCalledTimes(3);
    // none of them is a failure: a pause that is not this instance's is passed in silence
    expect(warn).not.toHaveBeenCalled();
  });

  it("starts a pause that is being polled here once, however many looks see it, and again when it ended", async () => {
    let release: () => void = () => undefined;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { instance, polled } = look(
      [due("acme", "root-1", "p-1")],
      (_pause, _signal, onClaimed) => {
        onClaimed();
        return open;
      },
    );

    await instance.run();
    await instance.run();
    expect(polled).toHaveBeenCalledTimes(1);
    release();
    await instance.settled();
    await instance.run();
    await instance.settled();

    expect(polled).toHaveBeenCalledTimes(2);
  });

  it("a look waits for a poll only until it claimed or ended: a slow channel never stalls the loop", async () => {
    const never = new Promise<void>(() => undefined);
    const { instance, polled } = look(
      [due("acme", "root-1", "p-1", 1), due("acme", "root-2", "p-2", 2)],
      (_pause, _signal, onClaimed) => {
        onClaimed();
        return never;
      },
    );

    await instance.run();

    expect(polledIds(polled)).toEqual(["p-1", "p-2"]);
  });

  it("at the cap of polls in flight the sweep stops and the next look goes on from the last pause it passed", async () => {
    const many = Array.from({ length: POLL_IN_FLIGHT + 5 }, (_, n) =>
      due("acme", `root-${String(n)}`, `p-${String(n).padStart(2, "0")}`, n),
    );
    const never = new Promise<void>(() => undefined);
    const { instance, polled, find } = look(many, (_pause, _signal, onClaimed) => {
      onClaimed();
      return never;
    });

    await instance.run();

    expect(polled).toHaveBeenCalledTimes(POLL_IN_FLIGHT);
    await instance.run();
    // the second look continued after the last pause of the first: it read from that keyset, not from the start
    const second = find.mock.calls.at(-1);
    expect(second?.[2]).toEqual({
      at: minute(POLL_IN_FLIGHT - 1),
      tenantId: "acme",
      pauseId: `p-${String(POLL_IN_FLIGHT - 1)}`,
    });
  });

  it("pages of POLL_PAGE are read until a short one, each from the keyset after the last pause of the page before", async () => {
    const many = Array.from({ length: POLL_PAGE + 3 }, (_, n) =>
      due("acme", `foreign-${String(n)}`, `p-${String(n).padStart(3, "0")}`, n),
    );
    const { instance, find } = look(many);

    await instance.run();

    expect(find.mock.calls.map((call) => call[1])).toEqual([POLL_PAGE, POLL_PAGE]);
    expect(find.mock.calls[1]?.[2]).toEqual({
      at: minute(POLL_PAGE - 1),
      tenantId: "acme",
      pauseId: `p-${String(POLL_PAGE - 1).padStart(3, "0")}`,
    });
  });

  it("a poll that fails is told by name of the execution, never thrown, and the others go on", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { instance, polled, warn } = look(
        [due("acme", "root-1", "p-1", 1), due("acme", "root-2", "p-2", 2)],
        (pause) => {
          if (pause.pauseId === "p-1") return Promise.reject(new Error("the store is down"));
          return Promise.resolve();
        },
      );

      await instance.run();
      await instance.settled();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(polledIds(polled)).toEqual(["p-1", "p-2"]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "pause.poll-failed",
        "the poll of a pause of execution root-1 failed: Error: the store is down",
        { tenantId: "acme", executionId: "root-1" },
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a stop ends the look between two pauses; a poll that failed because of it is not told", async () => {
    const stop = new AbortController();
    const { instance, polled, warn } = look(
      [due("acme", "root-1", "p-1", 1), due("acme", "root-2", "p-2", 2)],
      (_pause, _signal, onClaimed) => {
        onClaimed();
        stop.abort();
        return Promise.reject(new Error("cut by the stop"));
      },
      { signal: stop.signal },
    );

    await instance.run();
    await instance.settled();

    expect(polledIds(polled)).toEqual(["p-1"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("settled() waits for the polls in flight: a stop is not complete before they end", async () => {
    let release: () => void = () => undefined;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { instance } = look([due("acme", "root-1", "p-1")], (_pause, _signal, onClaimed) => {
      onClaimed();
      return open;
    });
    await instance.run();
    let isSettled = false;

    const settled = instance.settled().then(() => {
      isSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(isSettled).toBe(false);
    release();
    await settled;

    expect(isSettled).toBe(true);
  });

  it("a pause the scan returns with no poll time is a bug of the store: the look fails naming it, polls nothing", async () => {
    const { instance } = look([
      asFixture<ReturnType<typeof due>>({ ...due("acme", "root-1", "p-1"), nextPollAt: undefined }),
    ]);

    await expect(instance.run()).rejects.toThrow(
      "unreachable: a pause the poll scan found has a poll due",
    );
  });

  it("is a look of the timers named polls, whose settled() waits for its polls", async () => {
    let release: () => void = () => undefined;
    const open = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    const polled = vi.fn((_pause: unknown, _signal: unknown, onClaimed: () => void) => {
      onClaimed();
      return open;
    });
    const infrastructure = {
      pausedExecutions: { findDuePolls: scanOf([due("acme", "root-1", "p-1")]) },
      records: { findByTenantIdAndRunId: () => Promise.resolve({ workflow: "desk-workflow" }) },
      clock: { now: () => new Date(AT) },
    };
    const timer = pollLookOf(
      asFixture<Parameters<typeof pollLookOf>[0]>(infrastructure),
      asFixture<Parameters<typeof pollLookOf>[1]>({ warn: vi.fn() }),
      [{ deps: { config: { name: "desk-workflow" } }, poll: polled }],
      new AbortController().signal,
    );

    await timer.run();
    let isSettled = false;
    const settled = (timer.settled?.() ?? Promise.resolve()).then(() => {
      isSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(isSettled).toBe(false);
    release();
    await settled;

    expect(timer.name).toBe("polls");
    expect(polled).toHaveBeenCalledTimes(1);
  });
});

describe("#1492: PollLook is exported as the class the timers build", () => {
  it("a look is a class of its own", () => {
    expect(typeof PollLook).toBe("function");
  });

  it("reports a poll refusal to leave when returned, skips it when undefined, and tolerates an absent leave callback", async () => {
    const pause = due("acme", "root-1", "p-1");
    const leave = vi.fn(() => Promise.resolve());
    const warn = vi.fn();
    const runWith = (left: WakeRefusalReason | undefined, onLeave?: typeof leave) => {
      const sources = {
        pauses: { findDuePolls: scanOf([pause]) },
        records: { findByTenantIdAndRunId: () => Promise.resolve({ workflow: "desk-workflow" }) },
        polls: new Map([["desk-workflow", () => Promise.resolve(left)]]),
        clock: { now: () => new Date(AT) },
        log: { warn },
        signal: new AbortController().signal,
        ...(onLeave === undefined ? {} : { leave: onLeave }),
      };
      return new PollLook(asFixture<PollSources>(sources));
    };

    const reported = runWith(WakeRefusalReason.Incompatible, leave);
    await reported.run();
    await reported.settled();
    expect(leave).toHaveBeenCalledExactlyOnceWith(
      pause,
      WakeRefusalKind.Poll,
      WakeRefusalReason.Incompatible,
    );

    leave.mockClear();
    const quiet = runWith(undefined, leave);
    await quiet.run();
    await quiet.settled();
    expect(leave).not.toHaveBeenCalled();

    const withoutLeave = runWith(WakeRefusalReason.Incompatible);
    await withoutLeave.run();
    await expect(withoutLeave.settled()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});
