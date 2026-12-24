/**
 * #1400: the recovery loop and the erasures it finishes. One that takes long, or hangs, must not keep the runs of an
 * instance that died waiting: the loop waits for it so long and goes on, the erasure beside it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ErasureLook } from "../../src/infrastructure/erasure-look.js";
import {
  startRecoverySweep,
  SWEEP_EVERY,
  type RecoverySweep,
} from "../../src/infrastructure/recovery.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { Turn } from "../../src/turns/index.js";
import { seconds } from "../../src/units/index.js";

const CRASHED = {
  id: "turn-1",
  runId: "run-1",
  threadId: "thread-1",
  tenantId: "default",
  workflow: "orders-workflow",
  status: "running",
} as Turn;

let sweep: RecoverySweep | undefined;
let release: () => void = () => undefined;

afterEach(async () => {
  release();
  await sweep?.stop();
  sweep = undefined;
});

/** A sweep whose erasures are `resume`, on a store whose crashed root appears when `crash` is called. */
function sweeping(
  resume: (look: ErasureLook) => Promise<number>,
  erasures = { resume, lookTimeout: seconds(10) },
) {
  const clock = new VirtualClock();
  const running: Turn[] = [];
  const recover = vi.fn(() => Promise.resolve());
  const log = { warn: vi.fn(), error: vi.fn() };
  sweep = startRecoverySweep({
    records: { findByStatus: () => Promise.resolve({ items: running }) } as never,
    workflows: new Map([["orders-workflow", recover]]),
    log: log as never,
    signal: new AbortController().signal,
    clock,
    erasures,
  } as never);
  return { clock, recover, log, crash: () => running.push(CRASHED), sweep };
}

/** An erasure that ends only when the test lets it. */
const held = () =>
  vi.fn(
    (_look: ErasureLook) =>
      new Promise<number>((resolve) => {
        release = () => {
          resolve(1);
        };
      }),
  );

describe("#1400: an erasure that takes long beside the recovery of crashed runs", () => {
  it("holds a look up for its time limit only: the next one recovers the run, and starts no second erasure", async () => {
    const resume = held();
    const { clock, recover, crash, sweep: one } = sweeping(resume);
    const startedAt = clock.now().getTime();
    await clock.advance(seconds(9));
    crash();
    expect(one.lastSweptAt().getTime()).toBe(startedAt);

    await clock.advance(seconds(1));
    expect(one.lastSweptAt().getTime()).toBe(startedAt + seconds(10));
    expect(recover).not.toHaveBeenCalled();

    await clock.advance(SWEEP_EVERY);
    expect(recover).toHaveBeenCalledOnce();
    // nor does the look after it wait for the same erasure without end
    for (let n = 0; n < 5; n += 1) await clock.advance(seconds(10));
    expect(recover.mock.calls.length).toBeGreaterThan(1);
    expect(resume).toHaveBeenCalledOnce();
  });

  it("the application gives the sweep its erasures after it started: the next look runs those", async () => {
    const placeholder = vi.fn(() => Promise.resolve(0));
    const erasures = { resume: placeholder, lookTimeout: seconds(10) };
    const { clock } = sweeping(placeholder, erasures);
    await clock.advance(seconds(1));
    const real = vi.fn(() => Promise.resolve(0));
    erasures.resume = real;

    await clock.advance(SWEEP_EVERY);

    expect(placeholder).toHaveBeenCalledOnce();
    expect(real).toHaveBeenCalledOnce();
  });

  it("is asked for again once it ended", async () => {
    const resume = held();
    const { clock } = sweeping(resume);
    await clock.advance(seconds(10));
    release();
    await clock.advance(SWEEP_EVERY);

    expect(resume).toHaveBeenCalledTimes(2);
  });

  it("one that ends at once costs the look no time", async () => {
    const { clock, sweep: one } = sweeping(() => Promise.resolve(0));
    const startedAt = clock.now().getTime();
    await clock.advance(seconds(1));

    expect(one.lastSweptAt().getTime()).toBe(startedAt);
  });

  it("one that fails after the look went on is told all the same", async () => {
    let fail: (error: Error) => void = () => undefined;
    const { clock, log } = sweeping(
      () =>
        new Promise<number>((_resolve, reject) => {
          fail = reject;
        }),
    );
    await clock.advance(seconds(10));
    fail(new Error("the store is down"));
    await clock.advance(seconds(1));

    expect(log.error).toHaveBeenCalledWith(
      "recovery.failed",
      "recovery could not finish an unfinished erasure: Error: the store is down",
      expect.anything(),
    );
    release = () => {
      fail(new Error("over"));
    };
  });

  it("is told of the stop, and the stop waits for it", async () => {
    const resume = held();
    const { clock, sweep: one } = sweeping(resume);
    await clock.advance(seconds(10));
    const look = resume.mock.calls[0]?.[0];
    expect(look?.isStopped()).toBe(false);
    let hasStopped = false;

    const stopped = one.stop().then(() => {
      hasStopped = true;
    });
    await clock.advance(seconds(1));

    expect(look?.isStopped()).toBe(true);
    expect(hasStopped).toBe(false);
    release();
    await stopped;
    expect(hasStopped).toBe(true);
  });
});
