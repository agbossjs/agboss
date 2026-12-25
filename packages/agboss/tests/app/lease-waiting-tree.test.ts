/**
 * #1614: a held lease tells this process that its tree only waits for remote children, so the tree is not counted as one about to take
 * a step slot. Said while the lease is yielded, and taken back when the tree goes on, is released or is lost.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { describe, expect, it } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";

const settled = async (): Promise<void> => {
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** The lease of one tree, which waits for a child until `childEnds`. */
async function waitingTree(rootExecutionId: string) {
  const clock = new VirtualClock();
  const store = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    applicationOn("waiting", "w-1"),
    new InMemoryDatabase(),
  );
  const isWaiting = (): boolean =>
    remoteChildSignals.isParentWaiting(treeKeyOf("acme", rootExecutionId));
  const lease = await executionLeasesOf(store, clock, NO_LOSS).hold(
    { tenantId: "acme", rootExecutionId },
    undefined,
    TEST_TAKE,
  );
  expect(isWaiting()).toBe(false);
  let childEnds = (): void => undefined;
  const child = new Promise<void>((resolve) => {
    childEnds = resolve;
  });
  const waited = lease.yieldWhile(() => child).catch((error: unknown) => error);
  await settled();
  return {
    clock,
    store,
    lease,
    waited,
    isWaiting,
    childEnds: () => {
      childEnds();
    },
  };
}

describe("a tree that only waits for its remote children", () => {
  it("is known as waiting until it goes on", async () => {
    const tree = await waitingTree("goes-on");
    expect(tree.isWaiting()).toBe(true);

    tree.childEnds();
    await tree.waited;

    expect(tree.isWaiting()).toBe(false);
    await tree.lease.release();
  });

  it("is at work while one of its steps runs", async () => {
    const tree = await waitingTree("step");

    const leave = await tree.lease.enterStep();
    expect(tree.isWaiting()).toBe(false);
    leave();
    await settled();

    expect(tree.isWaiting()).toBe(true);
    await tree.lease.release();
  });

  it("is forgotten once its lease is released", async () => {
    const tree = await waitingTree("released");

    await tree.lease.release();

    expect(tree.isWaiting()).toBe(false);
  });

  it("is forgotten once its lease is lost", async () => {
    const tree = await waitingTree("lost");
    tree.store.renew = () => Promise.resolve(undefined);

    await tree.clock.advance(seconds(31));
    await settled();

    expect(tree.lease.signal.aborted).toBe(true);
    expect(tree.isWaiting()).toBe(false);
  });
});
