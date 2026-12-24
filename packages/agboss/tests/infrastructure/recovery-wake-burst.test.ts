/**
 * #1614: a burst of answers recorded on one instance starts no more recoveries than it has step slots free — one that has not
 * taken its slot yet counts as taking it. The rest is left to a second look and to the sweep, here or on an idle instance.
 */
import { describe, expect, it } from "vitest";
import { startRecoverySweep, type RecoverySources } from "../../src/infrastructure/recovery.js";
import { scopeKeyOf } from "../../src/app/lease-lost.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";

const TENANT = "default";
const SLOTS = 3;

/** An instance of three step slots whose recoveries hold until told; `held` are the trees with a slot. */
function instanceOf() {
  const started: string[] = [];
  const held = new Set<string>();
  const ends = new Map<string, () => void>();
  const capacity = {
    maxConcurrentSteps: SLOTS,
    busySlots: () => held.size,
    waitingSteps: () => 0,
    freeSlots: () => SLOTS - held.size,
    holdsSlot: (holder: string) => held.has(holder),
  };
  const clock = new VirtualClock(new Date(TEST_START));
  const sources = {
    records: {
      findByStatus: () => Promise.resolve({ items: [] }),
      findByTenantIdAndRunId: (tenantId: string, runId: string) =>
        Promise.resolve({ id: runId, runId, tenantId, workflow: "w", status: "running" }),
    },
    workflows: new Map([
      [
        "w",
        ({ id }: { readonly id: string }) =>
          new Promise<void>((end) => {
            started.push(id);
            ends.set(id, end);
          }),
      ],
    ]),
    clock,
    log: { error: () => undefined, warn: () => undefined, info: () => undefined },
    signal: new AbortController().signal,
    capacity,
  };
  const sweep = startRecoverySweep(sources as never as RecoverySources);
  const wake = (id: string) => {
    sweep.wake({ tenantId: TENANT, rootExecutionId: id });
  };
  const takesSlot = (id: string) => held.add(scopeKeyOf(TENANT, id));
  const finish = (id: string) => {
    held.delete(scopeKeyOf(TENANT, id));
    ends.get(id)?.();
  };
  const stop = async () => {
    const done = sweep.stop();
    for (const end of ends.values()) end();
    await done;
  };
  return { clock, started, wake, takesSlot, finish, stop };
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((next) => setImmediate(next));
};

describe("a burst of answers", () => {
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
    one.wake("later");
    await settle();
    expect(one.started.slice(SLOTS)).toEqual(["later"]);
    await one.stop();
  });

  it("the rest is looked at once more within the same bound, and then left to the sweep", async () => {
    const one = instanceOf();
    for (let i = 0; i < 10; i += 1) one.wake(`r-${String(i)}`);
    await settle();
    one.finish("r-1");
    await settle();
    await one.clock.advance(1_000);
    await settle();
    expect(one.started).toHaveLength(SLOTS + 1);
    await one.stop();
  });
});
