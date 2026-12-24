/**
 * #1616 R2: a child paused for longer than the sweep of ended trees looks back still leaves its place to its own child. Its row keeps the
 * token of its last mark for good, so the lease it takes when the answer comes must go on from there: with its lease row swept, the token
 * starts at 1 again, every mark is refused as a late one, and at a cap of 1 the tree waits for ever. Needs #1735, which judges a child's
 * lease by its root: on a main without it this test fails.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { days, seconds } from "../../src/units/index.js";
import { STORES, type QueuePair } from "./fixtures/queue-pairs.js";

const CAP_OF_ONE = {
  strategy: QueueBalancingStrategy.TenantRoundRobin,
  maxConcurrentPerTenant: 1,
};
const TREE = { tenantId: "A", rootExecutionId: "root" };

const leaseOf = async ({ leases }: QueuePair, executionId: string) => {
  const lease = await leases.acquire("A", executionId, seconds(30));
  if (lease === undefined) throw new Error(`the lease of ${executionId} was refused`);
  return lease;
};

const claimed = async ({ children }: QueuePair) =>
  (await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, CAP_OF_ONE))?.executionId;

describe.each(STORES)("#1616 R2: a child paused past the sweep's horizon, on %s", (_name, open) => {
  it("waits for its own child again, and the tenant's one place is the grandchild's", async () => {
    const pair = open()();
    const { children, leases, clock } = pair;
    for (const executionId of ["root", "child", "grandchild"])
      await leases.claimExecutionId({ ...TREE, executionId });
    await children.saveIfAbsent(queuedChild("child", TREE));
    expect(await claimed(pair)).toBe("child");
    const first = await leaseOf(pair, "child");
    // it waited for a child once and went on, under the next token; then it asked a person and rests
    expect(await children.markWaitingForChildren?.("A", "child", true, first.token)).toBe(true);
    await leases.yield(first);
    const went = await leases.reclaim(first, seconds(30));
    if (went === undefined) throw new Error("the holder must get its lease back");
    expect(await children.markWaitingForChildren?.("A", "child", false, went.token)).toBe(true);
    await children.completeByTenantIdAndExecutionId("A", "child", {
      status: ExecutionRecordStatus.Paused,
    });
    await leases.release(went);

    await clock.advance(days(2));
    await leases.deleteEndedTreeMetadataBefore(clock.now(), 100, ({ rootExecutionId }) =>
      Promise.resolve(rootExecutionId !== "root"),
    );

    const resumed = await leaseOf(pair, "child");
    expect(resumed.token).toBeGreaterThan(went.token);
    await children.saveIfAbsent(queuedChild("grandchild", { ...TREE, depth: 3 }));
    expect(await claimed(pair)).toBeUndefined();
    expect(await children.markWaitingForChildren?.("A", "child", true, resumed.token)).toBe(true);
    expect(await claimed(pair)).toBe("grandchild");
  });
});
