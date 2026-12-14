/**
 * #1635: a waiter asks `ps` whether a live holder's pid is still the holder's process at most once a second of its wait,
 * not at each 25 ms poll. `ps -o etime=` counts whole seconds: the 480 synchronous spawns of a 12 s wait learned nothing
 * the 13 of one a second do not, and two thousand of them in one test held a CI worker's event loop for half a minute.
 */
import { readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { LockClock } from "../../src/skills/lock-clock.js";

/** How many times `ps` was spawned. */
const seen = vi.hoisted((): { ps: number } => ({ ps: 0 }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((command: string, ...rest: never[]) => {
      if (command === "ps") seen.ps += 1;
      return actual.spawnSync(command, ...rest);
    }) as typeof actual.spawnSync,
  };
});

const { DEFAULT_LOCK, withSyncLock } = await import("../../src/skills/lock.js");
const { OWNER_PREFIX, newOwner } = await import("../../src/skills/lock-owner.js");
const { lockOf, oldProject, writeLock } = await import("./lock-helpers.js");

const HOUR = 60 * 60_000;

/** The real wall clock and a monotonic one that only a sleep moves: a 12 s wait without waiting. */
function fakeClock(): LockClock {
  let monoMs = 1_000_000;
  return {
    wall: () => Date.now(),
    mono: () => monoMs,
    sleep: (ms) => {
      monoMs += ms;
    },
  };
}

describe("#1635: a waiter asks ps about a live holder once a second", () => {
  it("a live pid whose start does not fit: ps is asked once a second of the 12 s wait, the lock is not taken", () => {
    const root = oldProject();
    // this process's pid, alive, with a start an hour off: a reused pid; 2 min old, past the 30 s before ps is asked
    const holder = writeLock(root, { procStart: newOwner().procStart - HOUR }, 2 * 60_000);
    seen.ps = 0;

    const taken = withSyncLock(root, () => 1, { ...DEFAULT_LOCK, clock: fakeClock() });

    expect(taken).toBeUndefined();
    // asked at 0, 1, …, 12 s of the wait: still asked again while it waits, never at each of its 481 polls
    expect(seen.ps).toBeGreaterThanOrEqual(DEFAULT_LOCK.waitMs / 1_000);
    expect(seen.ps).toBeLessThanOrEqual(DEFAULT_LOCK.waitMs / 1_000 + 1);
    expect(readdirSync(lockOf(root))).toContain(`${OWNER_PREFIX}${holder.token}`);
  });

  it("a live holder whose start fits: asked as rarely, and never taken", () => {
    const root = oldProject();
    const holder = writeLock(root, {}, 2 * 60_000);
    seen.ps = 0;

    const taken = withSyncLock(root, () => 1, { ...DEFAULT_LOCK, clock: fakeClock() });

    expect(taken).toBeUndefined();
    expect(seen.ps).toBeGreaterThanOrEqual(DEFAULT_LOCK.waitMs / 1_000);
    expect(seen.ps).toBeLessThanOrEqual(DEFAULT_LOCK.waitMs / 1_000 + 1);
    expect(readdirSync(lockOf(root))).toEqual([`${OWNER_PREFIX}${holder.token}`]);
  });
});
