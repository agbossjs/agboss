/**
 * #481 AC1: a store author's target, built only from the public entries (the lease store of
 * tests/fixtures/contracts/map-lease-store.ts imports `@agboss/core` and `/units` only), passes the
 * published lease contract — once synchronous and without `close`, once with an async `instance`,
 * an async `reset` and a `close`, every built store closed.
 */
import { describe, expect, it } from "vitest";
import { executionLeaseContract } from "../../../src/testing/contracts/index.js";
import type { ContractTarget } from "../../../src/testing/contracts/index.js";
import {
  LeaseTable,
  MapExecutionLeaseRepository,
} from "../../fixtures/contracts/map-lease-store.js";

let table = new LeaseTable();

describe("#481 AC1: an external-style target passes the lease contract", () => {
  executionLeaseContract({
    name: "external",
    reset: () => {
      table = new LeaseTable();
    },
    instance: (seam) => new MapExecutionLeaseRepository(table, seam.storeClock, seam.application),
  });
});

const lifecycle = { resets: 0, built: 0, closed: new Set<MapExecutionLeaseRepository>() };

const asyncTarget: ContractTarget<MapExecutionLeaseRepository> = {
  name: "external, async",
  reset: async () => {
    await Promise.resolve();
    table = new LeaseTable();
    lifecycle.resets += 1;
  },
  instance: async (seam) => {
    await Promise.resolve();
    lifecycle.built += 1;
    return new MapExecutionLeaseRepository(table, seam.storeClock, seam.application);
  },
  close: async (store) => {
    await Promise.resolve();
    lifecycle.closed.add(store);
  },
};

describe("#481: an async instance and an async reset", () => {
  executionLeaseContract(asyncTarget);

  it("each case reset the store once and closed both instances it built", () => {
    // the lease contract's cases ran above, in order (#501: two of takenOverFrom; #516: ten of
    // a yielded lease, five of its edges (G7: its time left); #520: eight of a retired lease, five of its edges, four
    // of the take of finished work; #534: the two cases exactly at the expiry replaced by fifteen of
    // the lease's expiry and six of the framework's holder at it; its acceptance: six races at the
    // edges and the renewal's end counted from it; #533: six of the store's time as the authority; #591: five of an execution's identity; #695: three races of two takes of a free lease; #909: five of a tree's cancel mark; #1117: one of the mark on the lease row; #1152: two of reading it; #1341b: seven of a tree's stop mark; #1341c: eight of its external pause and fence; #1341d: one of a cancel with its status transition; #1458: eight of the framework's hold; #1529: seven of an operator's pending directive; #1597: three of its erasure side; #1604: three of an erased tree's marks; #1689: one of what an erased tree is said to be; #1552: three of a cancel bound to a tree's hold; #1341c: two of the mirror of a cluster's lease; #1851: two of a hold of a reason this build does not know; #1859: one of the hold and the pause read beside the marks; #1843: one of a lift bound to its hold's epoch; #1341: thirteen of a tree's undos and its stop; #1621: seven of a fork's link to its source)
    expect(lifecycle.resets).toBe(159);
    expect(lifecycle.built).toBe(318);
    expect(lifecycle.closed.size).toBe(318);
  });
});
