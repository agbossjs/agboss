import { expect } from "vitest";
import {
  CLUSTER_LEASE_EXPIRY,
  ClusterLeaseSyncOutcome,
  type ClusterLeaseMirror,
} from "../../infrastructure/cluster-lease-types.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease.repository.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";

/**
 * The mirror of a cluster's lease in a database's lease store (#1321e, `ClusterLeaseMirror`), without a cluster: what
 * `syncClusterLease` does to the fence. The cluster lease store over this one relies on it, and a store's own suite runs
 * without a cluster, so the rule is held here for every database.
 */

const TREE = { tenantId: "default", rootExecutionId: "root-1" };

const leaseAt = (token: number): ExecutionLease => ({
  ...TREE,
  holderInstanceId: "instance-1",
  token,
  expiresAt: CLUSTER_LEASE_EXPIRY,
  remaining: seconds(30),
});

const isMirror = (
  store: ExecutionLeaseRepository,
): store is ExecutionLeaseRepository & ClusterLeaseMirror =>
  typeof Reflect.get(store, "syncClusterLease") === "function";

/** `check` on the store as a mirror; a store of a cluster itself mirrors none, and has no such rule. */
const onMirror =
  (
    check: (store: ExecutionLeaseRepository & ClusterLeaseMirror) => Promise<void>,
  ): ContractCase<ExecutionLeaseRepository>["run"] =>
  async ({ first }) => {
    if (isMirror(first)) await check(first);
    else expect(Reflect.get(first, "syncClusterLease")).toBeUndefined();
  };

const { Synced, Behind } = ClusterLeaseSyncOutcome;

/** The cases of the mirror. */
export const LEASE_MIRROR_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1341c: a cluster lease its holder takes back under an Immediate pause inherits the fence at its token; an acquire's does not",
    run: onMirror(async (store) => {
      await store.syncClusterLease(leaseAt(3));
      await store.requestPause(TREE, { mode: InterruptMode.Immediate });

      expect(await store.syncClusterLease(leaseAt(4))).toEqual({ outcome: Synced });
      expect((await store.pauseOf(TREE)).fencedThroughToken).toBe(3);

      expect(await store.syncClusterLease(leaseAt(5), { isReclaim: true })).toEqual({
        outcome: Synced,
      });
      expect((await store.pauseOf(TREE)).fencedThroughToken).toBe(5);
    }),
  },
  {
    name: "#1341c: a cluster lease taken back with no pause, or behind the row, raises no fence",
    run: onMirror(async (store) => {
      await store.syncClusterLease(leaseAt(3), { isReclaim: true });
      const none = (await store.pauseOf(TREE)).fencedThroughToken;
      await store.requestPause(TREE, { mode: InterruptMode.Immediate });

      expect(await store.syncClusterLease(leaseAt(2), { isReclaim: true })).toEqual({
        outcome: Behind,
        rowToken: 3,
      });

      expect(none ?? 0).toBe(0);
      expect((await store.pauseOf(TREE)).fencedThroughToken).toBe(3);
    }),
  },
];
