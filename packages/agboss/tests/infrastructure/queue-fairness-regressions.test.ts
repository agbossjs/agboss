/**
 * #1616: what the review of the fair claim measured, on both of the core's stores (B1, B3, L2, L3, L4): the order at any distance between
 * claims and with a worker's clock ahead, a burst alone, the greatest weight, one tenant's hundred children under its cap, a claim given
 * back, and the retention of the tenants' virtual times.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import type { QueueClaimFairness } from "../../src/infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { minutes, ms } from "../../src/units/index.js";
import { STORES, type QueuePair } from "./fixtures/queue-pairs.js";

const T0 = Date.parse("2026-01-05T08:00:00Z");
const ROUND_ROBIN = { strategy: QueueBalancingStrategy.TenantRoundRobin };
const WEIGHTED = { strategy: QueueBalancingStrategy.TenantWeighted };

async function fill(
  { roots }: QueuePair,
  tenantId: string,
  count: number,
  from: number,
  tenantWeight = 1,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const id = `${tenantId}-${String(from + index)}`;
    await roots.enqueue(
      queuedRoot(id, {
        tenantId,
        threadId: id,
        tenantWeight,
        queuedAt: new Date(T0 + from + index),
      }),
    );
  }
}

/** The tenants of `count` claims, each ended at once, `gap` ms apart. */
async function served(
  { roots, clock }: QueuePair,
  count: number,
  fairness: QueueClaimFairness,
  gap = 0,
): Promise<string> {
  let tenants = "";
  for (let index = 0; index < count; index += 1) {
    const root = await roots.claimNextQueued(undefined, undefined, fairness);
    if (root === undefined) return tenants;
    tenants += root.tenantId;
    await roots.completeByTenantIdAndExecutionId(
      root.tenantId,
      root.executionId,
      ExecutionRecordStatus.Answered,
    );
    if (gap > 0) await clock.advance(ms(gap));
  }
  return tenants;
}

describe.each(STORES)("#1616: the fair order on %s", (_name, open) => {
  it.each([0, 100, 499, 501, 1000, 1001, 5000])(
    "claims %i ms apart: round-robin serves two tenants in turn, weights 4 and 1 four to one",
    async (gap) => {
      const turns = open()();
      await fill(turns, "A", 20, 0);
      await fill(turns, "B", 5, 1000);
      expect(await served(turns, 12, ROUND_ROBIN, gap)).toBe("ABABABABABAA");

      const weighted = open()();
      await fill(weighted, "A", 40, 1000, 4);
      await fill(weighted, "B", 40, 0, 1);
      const tenants = await served(weighted, 40, WEIGHTED, gap);
      expect(tenants.replaceAll("B", "")).toHaveLength(32);
    },
  );

  it("a tenant that used 200 free slots alone still has every second one when another comes", async () => {
    const pair = open()();
    await fill(pair, "A", 210, 0);
    await served(pair, 200, ROUND_ROBIN, 10);
    await fill(pair, "B", 20, 5000);
    expect(await served(pair, 10, ROUND_ROBIN, 10)).toBe("ABABABABAB");
  });

  it("one claim by a worker whose clock is five minutes ahead costs its tenant one turn", async () => {
    const store = open();
    const right = store(new VirtualClock(), "right");
    const fastClock = new VirtualClock();
    await fastClock.advance(minutes(5));
    const fast = store(fastClock, "fast");
    await fill(right, "A", 10, 0);
    await fill(right, "B", 10, 100);

    expect(await served(fast, 1, ROUND_ROBIN)).toBe("A");
    expect(await served(right, 6, ROUND_ROBIN, 100)).toBe("BABABA");
  });

  it("the greatest weight leaves a tenant of weight 1 its turn: one claim of a thousand and one", async () => {
    const pair = open()();
    await fill(pair, "A", 60, 0, 1000);
    await fill(pair, "B", 5, 100, 1);
    const tenants = await served(pair, 50, WEIGHTED);
    expect(tenants.replaceAll("A", "")).toHaveLength(1);
  });

  it("a hundred queued children of one tenant run no more than its cap at once, and another tenant's go on", async () => {
    const { children } = open()();
    const capped = { ...ROUND_ROBIN, maxConcurrentPerTenant: 2 };
    for (let index = 0; index < 100; index += 1)
      await children.saveIfAbsent(queuedChild(`c-${String(index)}`, { tenantId: "A" }));
    await children.saveIfAbsent(queuedChild("b-1", { tenantId: "B" }));

    const claimed: (string | undefined)[] = [];
    for (let slot = 0; slot < 16; slot += 1)
      claimed.push(
        (await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, capped))?.tenantId,
      );

    expect(claimed.filter((tenant) => tenant !== undefined).sort()).toEqual(["A", "A", "B"]);
    expect((await children.countByStatus()).queued).toBe(98);
  });

  it("a claim given back twice is given back once, though its tenant was claimed again in between", async () => {
    const pair = open()();
    const { roots } = pair;
    await fill(pair, "A", 4, 0);
    await fill(pair, "B", 3, 100);
    const onlyA = { ...ROUND_ROBIN, excludeTenantIds: ["B"] };
    const refused = await roots.claimNextQueued(undefined, undefined, onlyA);
    expect(refused?.executionId).toBe("A-0");
    const claimedAt = refused?.claimedAt ?? new Date(0);
    await roots.claimNextQueued(undefined, undefined, onlyA);
    await roots.claimNextQueued(undefined, undefined, onlyA);

    // A was charged three claims and has two: it stands level with B at the system's virtual time, and waits longer
    expect(await roots.requeueIfClaimed("A", "A-0", claimedAt)).toBe(true);
    expect(await roots.requeueIfClaimed("A", "A-0", claimedAt)).toBe(false);

    expect(await served(pair, 5, ROUND_ROBIN)).toBe("ABABB");
  });

  it("the retention removes the virtual times nobody touched since the cutoff, but not one still ahead of the system's", async () => {
    const pair = open()();
    await fill(pair, "old", 1, 0);
    await fill(pair, "ahead", 1, 10);
    await fill(pair, "waiting", 1, 20);
    expect(await served(pair, 2, ROUND_ROBIN)).toBe("oldahead");
    await pair.clock.advance(minutes(1));

    // V is at 1/3 + 1/2 of a charge: both had a whole one, and `waiting` its turn yet to come
    expect(await pair.roots.deleteExpiredBefore(pair.clock.now())).toBe(2);
    expect(pair.statesKept()).toBe(2);

    expect(await served(pair, 1, ROUND_ROBIN)).toBe("waiting");
    await pair.clock.advance(minutes(1));
    // nothing waits any more: the level goes, and its tenants with it, ahead or not
    await pair.roots.deleteExpiredBefore(pair.clock.now());
    expect([pair.statesKept(), pair.levelsKept()]).toEqual([0, 0]);
  });

  it("the retention removes a level nothing waits at, whole and by itself: the others keep their turns", async () => {
    const pair = open()();
    const { roots, children, clock } = pair;
    const save = (tenantId: string, depth: number, at: number) =>
      children.saveIfAbsent(
        queuedChild(`${tenantId}-d${String(depth)}-${String(at)}`, {
          tenantId,
          depth,
          queuedAt: new Date(T0 + at),
        }),
      );
    const claimChild = async () =>
      (await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, ROUND_ROBIN))
        ?.executionId;
    await save("A", 3, 0);
    for (const at of [0, 1]) await save("A", 2, at);
    await save("B", 2, 5);
    await fill(pair, "A", 1, 0);
    expect([await claimChild(), await claimChild()]).toEqual(["A-d3-0", "A-d2-0"]);
    expect(await served(pair, 1, ROUND_ROBIN)).toBe("A");
    expect([pair.statesKept(), pair.levelsKept()]).toEqual([3, 3]);

    // claimed from since the cutoff: every level stays
    await roots.deleteExpiredBefore(clock.now());
    expect(pair.levelsKept()).toBe(3);
    await clock.advance(minutes(1));
    await roots.deleteExpiredBefore(clock.now());

    // depth 2 has rows waiting: A had its turn there, and B is next
    expect([pair.statesKept(), pair.levelsKept()]).toEqual([1, 1]);
    expect([await claimChild(), await claimChild()]).toEqual(["B-d2-5", "A-d2-1"]);
  });

  it("#1665: a shadow moves no level's virtual time and no tenant's, and one that waits keeps no level", async () => {
    const pair = open()();
    const shadowOf = (executionId: string) =>
      queuedRoot(executionId, {
        ...{ tenantId: "S", threadId: executionId, queuedAt: new Date(T0), isShadowDryRun: true },
      });
    await pair.roots.enqueue(shadowOf("S-1"));
    expect(await served(pair, 1, ROUND_ROBIN)).toBe("S");
    expect([pair.statesKept(), pair.levelsKept()]).toEqual([0, 0]);

    await fill(pair, "A", 1, 0);
    expect(await served(pair, 1, ROUND_ROBIN)).toBe("A");
    expect([pair.statesKept(), pair.levelsKept()]).toEqual([1, 1]);
    await pair.roots.enqueue(shadowOf("S-2"));
    await pair.clock.advance(minutes(1));
    await pair.roots.deleteExpiredBefore(pair.clock.now());
    expect([pair.statesKept(), pair.levelsKept()]).toEqual([0, 0]);
  });

  it("the retention keeps a virtual time claimed since the cutoff", async () => {
    const pair = open()();
    await fill(pair, "A", 1, 0);
    await fill(pair, "B", 3, 10);
    const before = pair.clock.now();
    await served(pair, 4, ROUND_ROBIN);
    await pair.roots.deleteExpiredBefore(before);
    expect(pair.statesKept()).toBe(2);
  });
});
