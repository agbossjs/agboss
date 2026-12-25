import type {
  ErasureJob,
  ErasureOpen,
  ErasureScope,
  ErasureStatus,
  ScopedTreePage,
} from "./execution-erasure.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { Milliseconds } from "../units/index.js";
import { dataMapOf, type DataMap } from "./data-map.js";
import type { ExecutionIdStore } from "./execution-id-store.js";
import { storeDescriptorOf } from "./store-descriptor.js";
import { ExecutionLeaseRepository } from "./execution-lease.repository.js";
import { demandReadsOf } from "./lease-demand-delegates.js";

/**
 * What `ClusterExecutionLeaseRepository` hands to the database's lease store as it is (#1321e, D6): the
 * erasure's jobs and fence marks (#1471) and an operator's pending directive (#1529) — rows only the
 * database keeps, never mirrored to the cluster nor pushed as a mark (`redis#32`). The erasure's mark itself
 * (`markErased`) is the subclass's: it erases the cluster too, after the database (#1601).
 */
export abstract class ClusterFenceRows extends ExecutionLeaseRepository {
  constructor(protected readonly database: ExecutionIdStore) {
    super();
    Object.assign(this, demandReadsOf(database));
  }

  /**
   * What this store keeps of a person in the database (#1596): the data map of the database's lease store it hands
   * the rows above to — the fence row's pending directive and pause reason, the erasure's rows — beside its own
   * `dataMap`, which says what the cluster holds. The erasure contract sweeps and proves both; `undefined` when the
   * database store declares none. Read from its class (its prototype's constructor), so a proxy over the store — a test's
   * outage switch, a tracked store — declares what the store does.
   */
  databaseDataMap(): DataMap | undefined {
    const prototype: object | null = Object.getPrototypeOf(this.database) as object | null;
    return prototype === null ? undefined : dataMapOf(prototype.constructor);
  }

  /** The database the rows above are in, as its lease store declares it (`static store`); `undefined` when it does not. */
  databaseBackend(): string | undefined {
    const prototype: object | null = Object.getPrototypeOf(this.database) as object | null;
    return prototype === null ? undefined : storeDescriptorOf(prototype.constructor).backend;
  }

  readonly recordSteer: ExecutionIdStore["recordSteer"] = (t, r) => this.database.recordSteer(t, r);

  readonly pendingSteerOf: ExecutionIdStore["pendingSteerOf"] = (t) =>
    this.database.pendingSteerOf(t);

  readonly claimSteer: ExecutionIdStore["claimSteer"] = (t, s, k) =>
    this.database.claimSteer(t, s, k);

  readonly clearSteer: ExecutionIdStore["clearSteer"] = (t, s) => this.database.clearSteer(t, s);

  /** The database's word: the marks an erasure sets are its rows, and the cluster's store collects none. */
  readonly treeGoneOf: ExecutionIdStore["treeGoneOf"] = (e) => this.database.treeGoneOf(e);

  /** The undos of a tree are the database row's (`beginUndo`): the cluster is not asked. */
  readonly beginUndo: ExecutionIdStore["beginUndo"] = (t, l, u) => this.database.beginUndo(t, l, u);

  readonly finishUndo: ExecutionIdStore["finishUndo"] = (t, l, u) =>
    this.database.finishUndo(t, l, u);

  openErasure(request: ErasureOpen): Promise<ErasureJob> {
    return this.database.openErasure(request);
  }

  readonly actorRewriteOf: ExecutionIdStore["actorRewriteOf"] = (t, h) =>
    this.database.actorRewriteOf(t, h);

  readonly erasureJobOf: ExecutionIdStore["erasureJobOf"] = (j) => this.database.erasureJobOf(j);

  readonly unfinishedErasures: ExecutionIdStore["unfinishedErasures"] = (l) =>
    this.database.unfinishedErasures(l);

  readonly claimErasure: ExecutionIdStore["claimErasure"] = (j, d) =>
    this.database.claimErasure(j, d);

  saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean> {
    return this.database.saveErasureState(job, next, duration);
  }

  finishErasure(job: ErasureJob, report: string): Promise<boolean> {
    return this.database.finishErasure(job, report);
  }

  readonly cancelErasure: ExecutionIdStore["cancelErasure"] = (j) => this.database.cancelErasure(j);

  treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return this.database.treesOfScope(scope, page);
  }

  forksOf(
    source: ExecutionTree,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return this.database.forksOf(source, page);
  }
}
