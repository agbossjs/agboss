/**
 * #1614: the watch of recorded answers of one instance (`answered-watch.ts`): what the store tells reaches the sweep's `hear`,
 * a watch that does not open is asked for again at the sweep's time, one that broke is told to the log, and none outlives the stop.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  answeredWatchOf,
  startAnsweredWatch,
  watchTriedOf,
  type AnsweredWatchParts,
} from "../../src/application/answered-watch.js";
import type { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import type { AnsweredRoot } from "../../src/infrastructure/root-wakes.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { ms } from "../../src/units/index.js";
import { recordingLog, type SeenLogEntry } from "../helpers/log.js";

type Watch = NonNullable<PausedExecutionRepository["watchAnswered"]>;

const ROOT = { tenantId: "acme", rootExecutionId: "run-1" };

let clock: VirtualClock;
let entries: SeenLogEntry[];
let log: AnsweredWatchParts["log"];
let onAnswered: (root: AnsweredRoot) => void;
let onBroken: ((error: unknown) => void) | undefined;
const hear = vi.fn();
const close = vi.fn<() => Promise<void>>();
const watchAnswered = vi.fn<Watch>();

const started = () => startAnsweredWatch({ pauses: { watchAnswered }, hear, clock, log });

const openedTimes = (times: number) =>
  vi.waitFor(() => {
    expect(watchAnswered).toHaveBeenCalledTimes(times);
  });

beforeEach(() => {
  clock = new VirtualClock(new Date(TEST_START));
  ({ log, entries } = recordingLog());
  hear.mockReset();
  close.mockReset().mockResolvedValue(undefined);
  watchAnswered.mockReset().mockImplementation((answered, broken) => {
    onAnswered = answered;
    onBroken = broken;
    return Promise.resolve({ close });
  });
});

describe("the watch of recorded answers", () => {
  it("passes each answered tree to the sweep, and closes once at the stop", async () => {
    const watch = started();
    await openedTimes(1);

    onAnswered(ROOT);
    onAnswered(ROOT);

    expect(hear.mock.calls).toEqual([[ROOT], [ROOT]]);
    await watch.stop();
    expect(close).toHaveBeenCalledOnce();
    expect(entries).toEqual([]);
  });

  it("a signal that comes after the stop began wakes nothing", async () => {
    const watch = started();
    await openedTimes(1);

    const stopped = watch.stop();
    onAnswered(ROOT);
    await stopped;
    onAnswered(ROOT);

    expect(hear).not.toHaveBeenCalled();
  });

  it("a store without one is asked for nothing", async () => {
    const watch = startAnsweredWatch({ pauses: {}, hear, clock, log });

    await clock.advance(SWEEP_EVERY);
    await watch.stop();

    expect(entries).toEqual([]);
  });

  it("one that does not open is warned of and opened at the next sweep's time, not before", async () => {
    watchAnswered.mockRejectedValueOnce(new Error("no LISTEN"));
    const watch = started();
    await vi.waitFor(() => {
      expect(entries).toEqual([
        {
          level: "warn",
          code: "answers.watch-failed",
          message:
            "the watch of recorded answers did not open (an answer recorded elsewhere is continued at the sweep): Error: no LISTEN",
        },
      ]);
    });

    await clock.advance(ms(SWEEP_EVERY - 1));
    expect(watchAnswered).toHaveBeenCalledOnce();
    await clock.advance(ms(1));
    await openedTimes(2);
    onAnswered(ROOT);

    expect(hear).toHaveBeenCalledExactlyOnceWith(ROOT);
    await watch.stop();
    expect(close).toHaveBeenCalledOnce();
  });

  it("a stop while it waits to ask again ends at once and asks no more", async () => {
    watchAnswered.mockRejectedValue(new Error("no LISTEN"));
    const watch = started();
    await vi.waitFor(() => {
      expect(entries).toHaveLength(1);
    });

    await watch.stop();
    await clock.advance(SWEEP_EVERY);

    expect(watchAnswered).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it("one that broke is told to the log, and its signals count again once the store has it back", async () => {
    const watch = started();
    await openedTimes(1);

    onBroken?.(new Error("connection reset"));
    onAnswered(ROOT);

    expect(entries).toEqual([
      {
        level: "warn",
        code: "answers.watch-failed",
        message:
          "the watch of recorded answers broke (the store opens it again; answers recorded meanwhile are continued at the sweep): Error: connection reset",
      },
    ]);
    expect(hear).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(watchAnswered).toHaveBeenCalledOnce();
    await watch.stop();
  });

  it("a stop while it opens closes it once it is open", async () => {
    let open = (): void => undefined;
    watchAnswered.mockImplementation((answered) => {
      onAnswered = answered;
      return new Promise((resolve) => {
        open = () => {
          resolve({ close });
        };
      });
    });
    const watch = started();

    const stopped = watch.stop();
    expect(close).not.toHaveBeenCalled();
    open();
    await stopped;

    expect(close).toHaveBeenCalledOnce();
  });

  it("a close that fails is warned of and fails no stop", async () => {
    close.mockRejectedValue(new Error("gone"));
    const watch = started();
    await openedTimes(1);

    await watch.stop();

    expect(entries.map(({ message }) => message)).toEqual([
      "the watch of recorded answers did not close: Error: gone",
    ]);
  });

  it.each([
    ["opened", () => Promise.resolve({ close })],
    ["did not open", () => Promise.reject(new Error("no LISTEN"))],
  ])("says that it was tried once it %s, and not before", async (_how, open) => {
    let go = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    watchAnswered.mockImplementation(() => gate.then(open));
    const { tried, onTried } = watchTriedOf();
    let isTried = false;
    void tried.then(() => (isTried = true));
    const watch = startAnsweredWatch({ pauses: { watchAnswered }, hear, clock, log, onTried });
    await openedTimes(1);
    await new Promise((next) => setImmediate(next));
    expect(isTried).toBe(false);

    go();
    await tried;

    await watch.stop();
  });

  it("a store without a watch is tried at once", async () => {
    const { tried, onTried } = watchTriedOf();
    const watch = startAnsweredWatch({ pauses: {}, hear, clock, log, onTried });
    await expect(tried).resolves.toBeUndefined();
    await watch.stop();
  });

  it("answeredWatchOf forwards signals from the store watch to the sweep", async () => {
    const sweepHear = vi.fn();
    const watch = answeredWatchOf(
      { infrastructure: { pausedExecutions: { watchAnswered }, clock }, log } as never,
      { hear: sweepHear },
    );
    await openedTimes(1);

    onAnswered(ROOT);

    expect(sweepHear).toHaveBeenCalledExactlyOnceWith(ROOT);
    await watch.stop();
  });
});
