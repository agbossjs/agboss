import type { ExecutionIdStore } from "../../infrastructure/execution-id-store.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";

/** What the cluster lease contract (#1321e) is given per instance. */

/** One instance's pair: the cluster's lease store, the database store it mirrors into, and the outage switches. */
export interface ClusterLeaseSet {
  /** The lease store under test: its liveness is the cluster's, its marks and tokens the database's. */
  readonly cluster: ExecutionLeaseRepository;
  /** The application's `ExecutionIdStore` — the database lease store of the same backing database. */
  readonly database: ExecutionIdStore;
  /** Makes every call of the cluster (or of the database) of this instance's pair reject, or answer again. */
  readonly outage: {
    cluster(isDown: boolean): void;
    database(isDown: boolean): void;
  };
  /**
   * Runs `act` and answers how many times the cluster was told `tree`'s marks while it ran (#1596), read at the cluster
   * and never through the lease store: a push is what wakes a watcher (Redis: a message on its marks channel naming the
   * tree, received before a sentinel published after `act`; the in-memory double: `InMemoryCluster.pushesOf`). Optional:
   * without it the cases that prove a command published nothing are skipped, never passed.
   */
  readonly marksPublishedDuring?: (
    tree: ExecutionTree,
    act: () => Promise<void>,
  ) => Promise<number>;
}
