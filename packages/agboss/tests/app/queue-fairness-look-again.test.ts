/**
 * #1616: a place under `maxConcurrentPerTenant` that another process frees. Nobody tells this instance of it, so while rows wait its
 * claimers look again after `lookAgainAfter` (5 seconds by default) instead of at the next sweep, which is 30 seconds away.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LookAgain } from "../../src/app/remote/look-pacing.js";
import { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
import type { QueueFairness } from "../../src/application/queue-fairness.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { minutes, seconds } from "../../src/units/index.js";
import { cluster, flush, START } from "./fixtures/fair-cluster.js";

const { TenantRoundRobin } = QueueBalancingStrategy;
const CAP_OF_ONE: QueueFairness = { balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 };

let live: ReturnType<typeof cluster> | undefined;
afterEach(async () => {
  await live?.stop();
  live = undefined;
});

/** One worker, while another process runs A-1 at the tenant's cap; `freed` is that run's end there, which this process does not hear of. */
async function heldElsewhere(settings: QueueFairness) {
  const fair = cluster(settings, 0, 4);
  live = fair;
  const other = fair.queueOf("elsewhere");
  await other.enqueue(queuedRoot("A-1", { tenantId: "a", queuedAt: new Date(START) }));
  await other.claimNextQueued();
  fair.startWorker(1);
  await flush();
  await fair.queue("a", "A-2", 1);
  expect(fair.started).toEqual([]);
  return {
    fair,
    freed: async (): Promise<void> => {
      await other.completeByTenantIdAndExecutionId("a", "A-1", ExecutionRecordStatus.Answered);
      await flush();
    },
  };
}

describe("#1616: a place freed by another process is found by the next look, not by the sweep", () => {
  it("five seconds by default: the waiting root starts then, and not before", async () => {
    const { fair, freed } = await heldElsewhere(CAP_OF_ONE);
    await freed();
    await fair.clock.advance(seconds(4));
    await flush();
    expect(fair.started).toEqual([]);

    await fair.clock.advance(seconds(1));
    await flush();

    expect(fair.started).toEqual(["A-2"]);
  });

  it("the application's lookAgainAfter is what it waits, one look after another while the cap holds", async () => {
    const { fair, freed } = await heldElsewhere({ ...CAP_OF_ONE, lookAgainAfter: seconds(2) });
    for (let look = 0; look < 3; look += 1) {
      await fair.clock.advance(seconds(2));
      await flush();
    }
    expect(fair.started).toEqual([]);
    await freed();

    await fair.clock.advance(seconds(2));
    await flush();

    expect(fair.started).toEqual(["A-2"]);
  });

  it("nothing waits: no look but the sweep's", async () => {
    const fair = cluster(CAP_OF_ONE, 1, 4);
    live = fair;
    await flush();
    const calls = (): number => fair.claimCalls[0]?.mock.calls.length ?? 0;
    const before = calls();

    await fair.clock.advance(seconds(29));
    await flush();

    expect(calls()).toBe(before);
  });
});

/** A queue that says `queued` rows wait and that a cap holds every one. */
const heldQueue = (queued: number) => ({
  countByStatus: () => Promise.resolve({ queued }),
  hasQueuedUnderCap: () => Promise.resolve(false),
});

describe("#1616: when the wiring looks again", () => {
  const rigOf = (settings: QueueFairness) => {
    const clock = new VirtualClock();
    const wiring = new QueueFairnessWiring(settings, { clock });
    const look = vi.fn();
    return { clock, wiring, look, off: wiring.whenPlaceFreed(look) };
  };

  it("rows that wait begin one wait, however many looks found them", async () => {
    const { clock, wiring, look, off } = rigOf(CAP_OF_ONE);
    await wiring.lookAgainWhileWaiting(heldQueue(2));
    await wiring.lookAgainWhileWaiting(heldQueue(2));
    await wiring.skippedWhileWaiting("root", heldQueue(2));

    await clock.advance(seconds(5));
    expect(look).toHaveBeenCalledTimes(1);
    await clock.advance(minutes(1));
    expect(look).toHaveBeenCalledTimes(1);
    off();
  });

  it("claimed passes only the put-back tenant in excludeTenantIds when none were excluded", async () => {
    const { wiring } = rigOf(CAP_OF_ONE);
    wiring.putBack("root", { tenantId: "tenant-a", executionId: "r-1" });
    const seen: (readonly string[] | undefined)[] = [];
    const result = await wiring.claimed("root", (fairness) => {
      seen.push(fairness?.excludeTenantIds);
      return Promise.resolve("claimed");
    });
    expect(result).toBe("claimed");
    expect(seen).toEqual([["tenant-a"]]);
  });

  it("skippedWhileWaiting returns false without calling hasQueuedUnderCap when askedFor is undefined", async () => {
    const { wiring } = rigOf(CAP_OF_ONE);
    vi.spyOn(wiring, "askedFor").mockReturnValueOnce(undefined);
    const hasQueuedUnderCap = vi.fn(() => Promise.resolve(false));
    const skipped = await wiring.skippedWhileWaiting("root", {
      countByStatus: () => Promise.resolve({ queued: 1 }),
      hasQueuedUnderCap,
    });
    expect(skipped).toBe(false);
    expect(hasQueuedUnderCap).not.toHaveBeenCalled();
  });

  it("a look is nobody's call (#1865): it sees nothing of the run whose end freed the place", async () => {
    const request = new AsyncLocalStorage<string>();
    const { clock, wiring, look, off } = rigOf(CAP_OF_ONE);
    look.mockImplementation(() => request.getStore());

    await request.run("the run of tenant a", async () => {
      wiring.left({ tenantId: "a", executionId: "r-1" });
      await wiring.lookAgainWhileWaiting(heldQueue(1));
    });
    await clock.advance(seconds(5));

    expect(look.mock.results.map(({ value }) => value as unknown)).toEqual([undefined, undefined]);
    off();
  });

  it("no row waits, or the queue cannot be read: no look", async () => {
    const { clock, wiring, look, off } = rigOf(CAP_OF_ONE);
    await wiring.lookAgainWhileWaiting(heldQueue(0));
    await wiring.lookAgainWhileWaiting({
      countByStatus: () => Promise.reject(new Error("the queue is down")),
    });

    await clock.advance(minutes(1));

    expect(look).not.toHaveBeenCalled();
    off();
  });

  it("the instance's cap alone: its places are freed in this process, so nothing is waited for", async () => {
    const { clock, wiring, look, off } = rigOf({
      balancing: TenantRoundRobin,
      maxConcurrentPerTenantOnInstance: 1,
    });
    wiring.entered({ tenantId: "a", executionId: "r-1" });
    await wiring.lookAgainWhileWaiting(heldQueue(1));
    await wiring.skippedWhileWaiting("root", heldQueue(1));

    await clock.advance(minutes(1));

    expect(look).not.toHaveBeenCalled();
    off();
  });
});

describe("#1616: the wait is the claimers' own", () => {
  it("a claimer that stopped is not asked; the last one ends the wait, and a new one begins its own", async () => {
    const clock = new VirtualClock();
    const again = new LookAgain(clock, seconds(5));
    const [first, second] = [vi.fn(), vi.fn()];
    const offs = [again.add(first), again.add(second)];
    again.soon();
    offs[0]?.();
    await clock.advance(seconds(5));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    again.soon();
    offs[1]?.();
    await flush();
    const third = vi.fn();
    again.add(third);
    await clock.advance(seconds(5));
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    again.soon();
    await clock.advance(seconds(5));
    expect(third).toHaveBeenCalledTimes(1);
  });

  it("without a claimer no wait begins", async () => {
    const clock = new VirtualClock();
    const again = new LookAgain(clock, seconds(5));
    again.soon();
    const look = vi.fn();
    again.add(look);

    await clock.advance(minutes(1));

    expect(look).not.toHaveBeenCalled();
  });
});
