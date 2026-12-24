/**
 * #1616 AC2, AC3: the root workers of a cluster on one in-memory queue, a fake clock and runners the test ends by hand —
 * a tenant with a backlog never starves a tenant that came later, `maxConcurrentPerTenant` holds across two workers claiming at
 * once, `maxConcurrentPerTenantOnInstance` holds on one, and a claimer that died frees its tenant's places once its row is
 * queued again. No worker spins while a cap holds the rows: it is woken by an ended claim, a queued root, the sweep, or once per
 * `lookAgainAfter`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
import type { QueueFairness } from "../../src/application/queue-fairness.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seconds } from "../../src/units/index.js";
import { cluster, flush, START } from "./fixtures/fair-cluster.js";

const { TenantRoundRobin, Fifo } = QueueBalancingStrategy;
let live: ReturnType<typeof cluster> | undefined;
/** The cluster, once every worker has made its first look (its watch is open: a root queued now wakes it). */
const made = async (...args: Parameters<typeof cluster>): Promise<ReturnType<typeof cluster>> => {
  const fair = cluster(...args);
  live = fair;
  await vi.waitFor(() => {
    for (const spy of fair.claimCalls) expect(spy.mock.calls.length).toBeGreaterThan(0);
  });
  return fair;
};
afterEach(async () => {
  await live?.stop();
  live = undefined;
});

describe("#1616 AC2: a tenant with a backlog never starves a tenant that came later", () => {
  it("one slot, round-robin: the later tenant is served within two free slots of its first root, then in turn", async () => {
    const fair = await made({ balancing: TenantRoundRobin }, 1, 1);
    // the worker's slot is taken by A-0 before anything else is queued
    await fair.queue("a", "A-0", 0);
    for (let index = 1; index <= 5; index += 1) await fair.queue("a", `A-${String(index)}`, index);
    await fair.queue("b", "B-1", 10);
    await fair.queue("b", "B-2", 11);

    // A-0 took a slot nobody else wanted and owes nothing for it: `a` is level with `b`, and its A-1 waits longer than B-1
    for (const id of ["A-0", "A-1", "B-1", "A-2", "B-2"]) {
      expect(fair.started.at(-1)).toBe(id);
      await fair.end(id);
    }
    expect(fair.started).toEqual(["A-0", "A-1", "B-1", "A-2", "B-2", "A-3"]);
  });

  it("fifo is the order of 0.1.3: the later tenant waits behind the whole backlog", async () => {
    const plain = await made({ balancing: Fifo }, 1, 1);
    for (let index = 0; index < 4; index += 1) await plain.queue("a", `A-${String(index)}`, index);
    await plain.queue("b", "B-1", 10);

    for (const id of ["A-0", "A-1", "A-2"]) await plain.end(id);

    expect(plain.started).toEqual(["A-0", "A-1", "A-2", "A-3"]);
  });
});

describe("#1616 AC3: the cap of a tenant across the cluster and on an instance", () => {
  it("two workers claiming at once: the tenant never runs more than its cap, the other tenant takes the free slots, an ended root frees a place", async () => {
    const fair = await made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 }, 2, 4);
    for (let index = 1; index <= 6; index += 1) await fair.queue("a", `A-${String(index)}`, index);
    await fair.queue("b", "B-1", 20);
    await fair.queue("b", "B-2", 21);

    expect(fair.runningOf("a")).toBe(2);
    expect(fair.runningOf("b")).toBe(2);
    await fair.end("A-1");
    expect(fair.runningOf("a")).toBe(2);
    await fair.end("A-2");
    await fair.end("A-3");
    expect(fair.runningOf("a")).toBe(2);
    expect(fair.started.filter((id) => id.startsWith("A-"))).toHaveLength(5);
  });

  it("a cap holds the rows without a spin: no claim while the clock stands, one per lookAgainAfter as it moves, and the skip is counted by its cap", async () => {
    const fair = await made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 }, 1, 3);
    await fair.queue("a", "A-1", 1);
    await fair.queue("a", "A-2", 2);
    const calls = (): number =>
      fair.claimCalls.reduce((total, spy) => total + spy.mock.calls.length, 0);
    const before = calls();

    for (let turn = 0; turn < 5; turn += 1) await flush();

    expect(calls()).toBe(before);
    expect(fair.skips.length).toBeGreaterThan(0);
    expect(fair.skips.every((skip) => skip.queue === "root" && skip.scope === "cluster")).toBe(
      true,
    );
    // each look finds the cap still holding, and asks for one more
    for (let look = 1; look <= 5; look += 1) {
      await fair.clock.advance(seconds(5));
      await flush();
      expect(calls()).toBe(before + look);
    }
    await fair.end("A-1");
    expect(fair.started).toEqual(["A-1", "A-2"]);
  });

  it("maxConcurrentPerTenantOnInstance: one worker runs a tenant at most that many at once, and counts the skip as the instance's", async () => {
    const fair = await made(
      { balancing: TenantRoundRobin, maxConcurrentPerTenantOnInstance: 1 },
      1,
      3,
    );
    await fair.queue("a", "A-1", 1);
    await fair.queue("a", "A-2", 2);
    await fair.queue("b", "B-1", 3);

    expect(fair.started).toEqual(["A-1", "B-1"]);
    expect(fair.skips.at(-1)).toEqual({ queue: "root", scope: "instance" });
    await fair.end("A-1");
    expect(fair.started).toEqual(["A-1", "B-1", "A-2"]);
  });

  it("a worker that died leaves its tenant's places taken for its lease's length at most; its rows are queued again, none leaked", async () => {
    const fair = await made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 }, 0, 4);
    // a worker of another instance claimed two of A's roots and was killed: the rows stay Running
    const dead = fair.queueOf("dead");
    await dead.enqueue(queuedRoot("A-1", { tenantId: "a", queuedAt: new Date(START) }));
    await dead.enqueue(queuedRoot("A-2", { tenantId: "a", queuedAt: new Date(START + 1000) }));
    const lost = [await dead.claimNextQueued(), await dead.claimNextQueued()];
    // a live worker comes up with A's third root and B's first waiting
    await dead.enqueue(queuedRoot("A-3", { tenantId: "a", queuedAt: new Date(START + 5000) }));
    await dead.enqueue(queuedRoot("B-1", { tenantId: "b", queuedAt: new Date(START + 6000) }));
    fair.startWorker(1);
    await vi.waitFor(() => {
      expect(fair.started).toEqual(["B-1"]);
    });

    // the sweep of the live worker: the two claims are older than a lease, so their places are free, and the rows are queued again
    await fair.clock.advance(seconds(31));
    await flush();

    expect(lost.map((row) => row?.executionId)).toEqual(["A-1", "A-2"]);
    expect(fair.runningOf("a")).toBe(2);
    await fair.end(fair.started.at(-1) ?? "");
    await fair.end(fair.started.at(-1) ?? "");
    expect([...fair.started].sort()).toEqual(["A-1", "A-2", "A-3", "B-1"]);
  });
});

describe("#1616: what a claim is asked to keep to", () => {
  const settings = (over: Partial<QueueFairness>): QueueFairness => ({ balancing: Fifo, ...over });
  const row = (tenantId: string, executionId: string) => ({ tenantId, executionId });

  it("nothing for fifo with no cap: the order of 0.1.3", () => {
    expect(new QueueFairnessWiring(settings({})).claim()).toBeUndefined();
  });

  it("the strategy, the cluster cap and the tenants at the instance's cap: roots and children alike", () => {
    const wiring = new QueueFairnessWiring(
      settings({
        balancing: TenantRoundRobin,
        maxConcurrentPerTenant: 3,
        maxConcurrentPerTenantOnInstance: 2,
      }),
    );
    const open = { strategy: TenantRoundRobin, maxConcurrentPerTenant: 3 };
    wiring.entered(row("a", "r-1"));
    expect(wiring.claim()).toEqual(open);
    wiring.entered(row("a", "r-2"));
    wiring.entered(row("b", "r-3"));
    expect(wiring.claim()).toEqual({ ...open, excludeTenantIds: ["a"] });
    wiring.left(row("a", "r-1"));
    expect(wiring.claim()).toEqual(open);
    expect(wiring.hasCaps).toBe(true);
    expect(new QueueFairnessWiring(settings({ balancing: TenantRoundRobin })).hasCaps).toBe(false);
  });

  it("a run that waits for its children leaves its place of the instance's cap to them, and takes it back", () => {
    const wiring = new QueueFairnessWiring(settings({ maxConcurrentPerTenantOnInstance: 1 }));
    const holder = {};
    expect(wiring.claim()).toBeUndefined();
    wiring.entered(row("a", "r-1"));
    expect(wiring.claim()).toEqual({ strategy: Fifo, excludeTenantIds: ["a"] });

    remoteChildSignals.parentWaits(treeKeyOf("a", "r-1"), holder, true);
    expect(wiring.claim()).toBeUndefined();
    remoteChildSignals.parentWaits(treeKeyOf("a", "r-1"), holder, false);
    expect(wiring.claim()).toEqual({ strategy: Fifo, excludeTenantIds: ["a"] });
  });
});
