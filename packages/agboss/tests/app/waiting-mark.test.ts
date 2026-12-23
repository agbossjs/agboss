/**
 * #1616 B3: the mark a held lease writes on its run's queue row while the run only waits for its remote children — the cap counts no
 * such run, so its child always finds a place. Written at the yield and taken back at the reclaim, tried again until the store took
 * it, set back after a dead holder, and never a reason to stop the run.
 */
import { afterEach, describe, expect, it } from "vitest";
import { executionLeasesOf, type HeldExecutionLease } from "../../src/app/execution-leases.js";
import { callScopeOf, leaseScope } from "../../src/app/lease-scope.js";
import type { WaitingRows } from "../../src/app/waiting-mark.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { LeaseGate } from "../../src/testing/leases.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const KEY = treeKeyOf("acme", "root-1");

const settled = async (): Promise<void> => {
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A promise the test resolves. */
function gate(): { readonly passed: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    passed,
    open: () => {
      open();
    },
  };
}

/** Two instances' leases on one store, and the rows' marks: each call kept, refused while `isDown`, held at `until`. */
function world() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const rows = {
    marks: [] as string[],
    scopes: [] as unknown[],
    isDown: false,
    until: Promise.resolve(),
  };
  const waitingRows: WaitingRows = {
    markWaitingForChildren: async (tenantId, executionId, isWaiting) => {
      rows.marks.push(`${tenantId}/${executionId} ${String(isWaiting)}`);
      rows.scopes.push(callScopeOf().lease ?? null);
      await rows.until;
      if (rows.isDown) throw new Error("the queue is down");
      return true;
    },
  };
  /** The leases of one instance; `frozen` stops its store calls and its timers while closed, as a process that is gone. */
  const leasesOf = (instanceId: string, frozen = new LeaseGate()) => {
    const store = new InMemoryExecutionLeaseRepository(
      storeClockOf(clock),
      applicationOn("waiting", instanceId),
      database,
    );
    return executionLeasesOf(frozen.repositoryOf(store), frozen.clockOf(clock), { waitingRows });
  };
  return { clock, rows, leasesOf };
}

const held: HeldExecutionLease[] = [];
const holdBy = async (
  leases: ReturnType<ReturnType<typeof world>["leasesOf"]>,
): Promise<HeldExecutionLease> => {
  const lease = await leases.hold(TREE);
  held.push(lease);
  return lease;
};
afterEach(async () => {
  await Promise.all(held.splice(0).map((lease) => lease.release().catch(() => undefined)));
});

describe("#1616 B3: a run that only waits for its remote children says so on its queue row", () => {
  it("true at the yield, false at the reclaim; this process knows it meanwhile, and the claimers are woken once", async () => {
    const { rows, leasesOf } = world();
    const lease = await holdBy(leasesOf("w-1"));
    const wait = gate();
    let woken = 0;
    const stop = remoteChildSignals.onPlaceFreed(() => (woken += 1));

    const waiting = lease.yieldWhile(() => wait.passed);
    await settled();
    expect(rows.marks).toEqual(["acme/root-1 true"]);
    expect(remoteChildSignals.isParentWaiting(KEY)).toBe(true);
    wait.open();
    await waiting;
    await settled();
    stop();

    expect(rows.marks).toEqual(["acme/root-1 true", "acme/root-1 false"]);
    expect(remoteChildSignals.isParentWaiting(KEY)).toBe(false);
    expect(woken).toBe(1);
  });

  it("a store that did not take the mark is asked again in a second, until it does: no child waits for its own parent's place", async () => {
    const { clock, rows, leasesOf } = world();
    const lease = await holdBy(leasesOf("w-1"));
    const wait = gate();
    rows.isDown = true;
    let woken = 0;
    const stop = remoteChildSignals.onPlaceFreed(() => (woken += 1));

    const waiting = lease.yieldWhile(() => wait.passed);
    await settled();
    await clock.advance(seconds(1));
    await settled();
    expect(rows.marks).toEqual(["acme/root-1 true", "acme/root-1 true"]);
    expect(woken).toBe(0);
    rows.isDown = false;
    await clock.advance(seconds(1));
    await settled();
    expect(rows.marks).toHaveLength(3);
    expect(woken).toBe(1);
    await clock.advance(seconds(5));
    expect(rows.marks).toHaveLength(3);
    stop();

    wait.open();
    await waiting;
  });

  it("the run goes on while the mark is still being written: the last word is false, after a failed write too", async () => {
    const { clock, rows, leasesOf } = world();
    const lease = await holdBy(leasesOf("w-1"));
    const write = gate();
    rows.until = write.passed;
    rows.isDown = true;

    await lease.yieldWhile(() => Promise.resolve());
    expect(rows.marks).toEqual(["acme/root-1 true"]);
    write.open();
    await settled();
    rows.isDown = false;
    await clock.advance(seconds(1));
    await settled();

    expect(rows.marks).toEqual(["acme/root-1 true", "acme/root-1 false"]);
  });

  it("a holder that stops while it waits sets the row back, once; nothing is written after its release", async () => {
    const { clock, rows, leasesOf } = world();
    const lease = await holdBy(leasesOf("w-1"));
    void lease.yieldWhile(() => new Promise(() => undefined));
    await settled();

    await lease.release();
    await clock.advance(seconds(5));

    expect(rows.marks).toEqual(["acme/root-1 true", "acme/root-1 false"]);
    expect(remoteChildSignals.isParentWaiting(KEY)).toBe(false);
  });

  it("a run taken over from a dead holder is at work again, and the holder that lost it writes no more", async () => {
    const { clock, rows, leasesOf } = world();
    const dying = new LeaseGate();
    const first = await holdBy(leasesOf("w-1", dying));
    void first.yieldWhile(() => new Promise(() => undefined)).catch(() => undefined);
    await settled();
    dying.close();
    await clock.advance(seconds(31));
    rows.marks.length = 0;

    const second = await holdBy(leasesOf("w-2"));
    await settled();
    expect(rows.marks).toEqual(["acme/root-1 false"]);
    // the new holder's run waits in its turn; the old one wakes up, finds its lease gone and stops
    void second.yieldWhile(() => new Promise(() => undefined));
    await settled();
    dying.open();
    await clock.advance(seconds(5));
    await settled();
    await first.release().catch(() => undefined);

    expect(first.signal.aborted).toBe(true);
    expect(rows.marks).toEqual(["acme/root-1 false", "acme/root-1 true"]);
    expect(remoteChildSignals.isParentWaiting(KEY)).toBe(true);
  });

  it("the write is outside the lease: one that is never answered hands no run over", async () => {
    const { rows, leasesOf } = world();
    const lease = await holdBy(leasesOf("w-1"));

    await leaseScope(lease, () => lease.yieldWhile(() => Promise.resolve()));
    await settled();

    expect(rows.scopes).toEqual([null, null]);
  });

  it("a run that never waits writes nothing", async () => {
    const { rows, leasesOf } = world();
    const lease = await holdBy(leasesOf("w-1"));
    (await lease.enterStep())();
    await lease.release();

    expect(rows.marks).toEqual([]);
  });
});
