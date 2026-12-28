/**
 * #1614: a burst of answers recorded on one instance starts no more recoveries than it has step slots free — one that has not
 * taken its slot yet counts as taking it. The rest waits for a slot here and is started when a recovery ends, with no sweep.
 */
import { describe, expect, it, vi } from "vitest";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { startRecoverySweep } from "../../src/infrastructure/recovery.js";
import { scopeKeyOf } from "../../src/app/lease-lost.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import type { Turn } from "../../src/turns/index.js";
import { hours, seconds } from "../../src/units/index.js";

const TENANT = "default";
const SLOTS = 3;

/** An instance of three step slots whose recoveries hold until told; `held` are the trees with a slot. */
function instanceOf() {
  const started: string[] = [];
  const waiters = new Set<() => void>();
  const wakeWaiters = (): void => {
    const waiting = [...waiters];
    waiters.clear();
    for (const notify of waiting) notify();
  };
  const whenStarted = (count: number): Promise<void> =>
    started.length > count
      ? Promise.resolve()
      : new Promise((resolve) => {
          const check = (): void => {
            if (started.length > count) resolve();
            else waiters.add(check);
          };
          waiters.add(check);
        });
  const held = new Set<string>();
  const ends = new Map<string, () => void>();
  const ended = new Set<string>();
  const capacity = {
    maxConcurrentSteps: SLOTS,
    busySlots: () => held.size,
    waitingSteps: () => 0,
    freeSlots: () => SLOTS - held.size,
    holdsSlot: (holder: string) => held.has(holder),
  };
  const clock = new VirtualClock(new Date(TEST_START));
  const recover = ({ id }: Turn, _signal: AbortSignal, onTaken?: () => void): Promise<void> =>
    new Promise((end) => {
      started.push(id);
      wakeWaiters();
      onTaken?.();
      ends.set(id, end);
    });
  const records = {
    findByStatus: () => Promise.resolve({ items: [] }),
    findByTenantIdAndRunId: (tenantId: string, runId: string) =>
      Promise.resolve({
        ...{ id: runId, runId, tenantId, workflow: "w" },
        status: ended.has(runId) ? "answered" : "running",
      }),
  };
  const sweep = startRecoverySweep({
    records: records as never,
    workflows: new Map([["w", recover]]),
    clock,
    log: { warn: vi.fn(), error: vi.fn() } as never,
    signal: new AbortController().signal,
    pauses: new InMemoryPausedExecutionRepository(),
    pauseRecordRetention: hours(24),
    capacity,
  });
  const wake = (id: string) => {
    sweep.wake({ tenantId: TENANT, rootExecutionId: id });
  };
  const takesSlot = (id: string) => held.add(scopeKeyOf(TENANT, id));
  const finish = (id: string) => {
    ended.add(id);
    held.delete(scopeKeyOf(TENANT, id));
    ends.get(id)?.();
  };
  const stop = async () => {
    const done = sweep.stop();
    for (const end of ends.values()) end();
    await done;
  };
  return { clock, started, whenStarted, wake, takesSlot, finish, stop };
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((next) => setImmediate(next));
};

describe("a burst of answers", () => {
  it("executions that only wait for remote children leave their room to the next answers, with no sweep", async () => {
    const one = instanceOf();
    const holder = {};
    const waits = (id: string, isWaiting: boolean) => {
      remoteChildSignals.parentWaits(treeKeyOf(TENANT, id), holder, isWaiting);
    };
    for (let i = 0; i < 5; i += 1) one.wake(`r-${String(i)}`);
    await settle();
    expect(one.started).toEqual(["r-0", "r-1", "r-2"]);

    for (const id of ["r-0", "r-1", "r-2"]) waits(id, true);
    await one.clock.advance(seconds(1));
    await settle();
    expect(one.started.slice(SLOTS)).toEqual(["r-3", "r-4"]);

    // one goes on and counts again: with the two that were started there is no room
    waits("r-0", false);
    one.wake("late");
    await one.clock.advance(seconds(1));
    await settle();
    expect(one.started).toHaveLength(5);

    for (const id of ["r-1", "r-2"]) waits(id, false);
    await one.stop();
  });

  it("starts as many recoveries as slots are free, whether or not they have taken them", async () => {
    const one = instanceOf();
    for (let i = 0; i < 200; i += 1) one.wake(`r-${String(i)}`);
    await settle();
    expect(one.started).toEqual(["r-0", "r-1", "r-2"]);

    // a slot taken by one of them is not counted twice, and none is free
    one.takesSlot("r-0");
    one.wake("late");
    await settle();
    expect(one.started).toHaveLength(SLOTS);

    one.finish("r-0");
    await settle();
    expect(one.started.slice(SLOTS)).toEqual(["r-3"]);
    await one.stop();
  });

  it("200 answers, 3 slots, short continuations: all done in turn, with no time passed and so no sweep", async () => {
    const one = instanceOf();
    const before = one.clock.now();
    const ids = Array.from({ length: 200 }, (_, at) => `r-${String(at)}`);
    for (const id of ids) one.wake(id);
    for (let at = 0; at < ids.length; at += 1) {
      await one.whenStarted(at);
      expect(one.started.length).toBeLessThanOrEqual(at + SLOTS);
      one.finish(one.started[at] ?? "");
    }

    expect(one.started).toEqual(ids);
    expect(one.clock.now()).toEqual(before);
    await one.stop();
  });
});
