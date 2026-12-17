import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { Clock, RUNTIME_CLOCK } from "./clock.js";
import { ExecutionRecordStatus } from "./execution-record.repository.js";
import { erasing, erasedRootQueue } from "./in-memory-erase.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { stepOf } from "./in-memory-step.js";
import { mayClaimRoot, type RootClaimEligibility } from "./root-claim.js";
import {
  claimedRoot,
  isKeyExpired,
  rootClaimOrder,
  rootCountsOf,
  sameFingerprint,
  sameKey,
  withoutKey,
  type EnqueueRootOutcome,
  type RootExecutionQueueCounts,
  type RunningRootPage,
} from "./root-queue-results.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "./service-data-maps.js";
import type { ChildExecutionQueueWatch } from "./child-queue-results.js";

export type {
  EnqueueRootOutcome,
  RootClaimEligibility,
  RootExecutionQueueCounts,
  RunningRootPage,
};
export type { RootClaimEntry } from "./root-claim.js";

/** One queued root execution, as the queue keeps it (#1614, ADR-0045). */
export interface QueuedRootExecution {
  /** The tenant of its tree. */
  readonly tenantId: string;
  /** The root's own execution id, claimed in the lease store before the row is written. */
  readonly executionId: string;
  /** The thread it runs on. */
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  /** The workflow's `name` whose start it is. */
  readonly workflow: string;
  /** The start's name. */
  readonly start: string;
  /** `Queued` → `Running` (claimed) → `Paused` (rests at a pause) or `Answered` / `Failed` / `Cancelled`. */
  readonly status: ExecutionRecordStatus;
  /**
   * JSON (or AEAD ciphertext when `piiSecret` is configured, AAD `${tenantId}:${executionId}`) of
   * `{ input, contexts, deadlineAt?, inboundMesh?, traceparent? }`; `null` once an erasure tombstoned the row.
   */
  readonly payload: string | null;
  /** The tenant's weight in a fair claim (#1616); `1` until then. */
  readonly tenantWeight: number;
  readonly queuedAt: Date;
  /** The instance that claimed it (`applicationContext.instanceId`). */
  readonly instanceId?: string | undefined;
  readonly claimedAt?: Date | undefined;
  readonly endedAt?: Date | undefined;
  /** The build that queued it (#1465): its `buildId`, the hash of its resume snapshot, its rank. */
  readonly buildId?: string | undefined;
  readonly snapshotHash?: string | undefined;
  readonly buildSequence?: number | undefined;
  /** The digest of the business key (#825) under the current idempotency secret. */
  readonly idempotencyKeyDigest?: string | undefined;
  /** The same digest under the previous secret, during a rotation: matched, never stored. */
  readonly previousKeyDigest?: string | undefined;
  /** The fingerprint of `(workflow, start, input)` under the current secret. */
  readonly fingerprint?: string | undefined;
  readonly previousFingerprint?: string | undefined;
  /** When the business key stops replaying; `null` = never. */
  readonly idempotencyExpiresAt?: Date | null | undefined;
  /** Reserved for `#1615` `@Schedule` slot uniqueness (`"${application}:${schedule}:${slotMs}"`). */
  readonly scheduleSlotKey?: string | undefined;
  /** Optional `#1665` (`ADR-0048`) online experiment and canary build affinity fields. */
  readonly targetBuildId?: string | undefined;
  readonly targetProfile?: string | undefined;
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  readonly isShadowDryRun?: boolean | undefined;
  /** Set once an erasure tombstoned the row: its payload is gone, its key still refuses a replay. */
  readonly erased?: boolean | undefined;
}

/**
 * Infrastructure (#1614, ADR-0045): the durable queue of root executions accepted by `app.enqueue`. An `Ingress` or
 * `Api` instance writes a row and answers at once; any `Worker` (or `All`) instance with a free step slot claims the
 * longest-waiting row — atomically, so of two instances exactly one gets it — and runs it under the tree's lease.
 * Keyed by `(tenantId, executionId)`; with a business key, also by `(tenantId, idempotencyKeyDigest)`. It lives in
 * `@DatabaseStorage`, never in `@ClusterStorage`: an acknowledged `202 Accepted` root with no checkpoint must survive a
 * restart of a cache. Listed only in `@Application({ providers })`; the built-in default is in memory.
 */
export abstract class RootExecutionQueueRepository {
  /** Whether the store answers (#300): one fast round trip, never a scan. */
  abstract ping(): Promise<void>;
  /**
   * Saves a `Queued` root, in one atomic step: `erased` when its tree was erased (never written) or the row it would replay is an erased root's (never handed back), `replayed` with the
   * earlier row when its business key (`idempotencyKeyDigest`, or `previousKeyDigest` of a rotation) is live and its
   * fingerprint is the same, `conflict` when the fingerprint differs, else `enqueued`. A key that ran out is no key.
   */
  abstract enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome>;
  /** The root by its tenant and id; `undefined` when it is not (or no longer) kept. */
  abstract findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined>;
  /**
   * Claims the longest-waiting `Queued` root for this instance: `Running`, with its `instanceId` and `claimedAt`.
   * Atomic: a root is claimed once. With `eligibility` (#1465 R11) it skips every row the claiming build may not start.
   */
  abstract claimNextQueued(
    eligibility?: RootClaimEligibility,
  ): Promise<QueuedRootExecution | undefined>;
  /** Queues a claimed root again (its worker could not take the tree's lease): only when it is still the claim made at `claimedAt`. */
  abstract requeueIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
  ): Promise<boolean>;
  /** Ends a root this instance claimed (`Running`, its `instanceId`); `false` when it is not this instance's running root. */
  abstract completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean>;
  /**
   * Withdraws the `Queued` roots of a thread, atomically: a claim and a withdrawal of one row never both win. A row with a
   * business key stays as a `Cancelled` row with no payload (a replay finds it), any other is removed. Those withdrawn.
   */
  abstract withdrawQueuedByThread(
    tenantId: string,
    threadId: string,
  ): Promise<readonly QueuedRootExecution[]>;
  /** `withdrawQueuedByThread` for one root; `true` when this call withdrew it. */
  abstract withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean>;
  /** Releases unstarted `targetBuildId`-pinned roots back to `NULL` (and drops queued shadow forks) when `#1665` aborts an experiment. */
  abstract releasePinnedBuildForExperiment(experimentId: string): Promise<number>;
  /** The `Running` roots, a page at a time in key order: what the recovery sweep looks at for a claim whose worker died. */
  abstract findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage>;
  /** Removes the ended rows that ended before `cutoff` and whose business key ran out by then; how many. */
  abstract deleteExpiredBefore(cutoff: Date): Promise<number>;
  /** How many roots are `Queued` and `Running` over every tenant, and when the longest-waiting queued one was queued: one round trip. */
  abstract countByStatus(): Promise<RootExecutionQueueCounts>;
  /**
   * Wakes this instance's claimer soon after a root is queued by any instance, in any process: `onQueued` is a hint that
   * names no root, a wake-up lost costs at most one sweep. Optional: a store without it is never woken from outside.
   */
  watchQueued?(onQueued: () => void): Promise<ChildExecutionQueueWatch>;
  /** Tells the workers a root was queued (PostgreSQL `NOTIFY`): called after `enqueue`. Optional. */
  notifyWorkAvailable?(): Promise<void>;
}

/** Whether the key of an in-memory row is one of a queued row the claim may take. */
const isClaimable = (root: QueuedRootExecution, eligibility: RootClaimEligibility | undefined) =>
  root.status === ExecutionRecordStatus.Queued &&
  root.erased !== true &&
  mayClaimRoot(root, eligibility);

/**
 * The built-in default: the queue in this instance's memory — every operation is one synchronous step, so it is atomic.
 * The instances of one test share it (`testWith(App, { instances: 2 })`).
 */
@Injectable({ deps: [RUNTIME_CLOCK, ApplicationContext, IN_MEMORY_DATABASE] })
export class InMemoryRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;

  constructor(
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
    private readonly database: InMemoryDatabase,
  ) {
    super();
  }

  /** The same queue as another instance sees it. */
  asWorker(instanceId: string): InMemoryRootExecutionQueueRepository {
    const context = applicationContextAs(this.applicationContext, instanceId);
    return new InMemoryRootExecutionQueueRepository(this.clock, context, this.database);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    return stepOf(() => this.#enqueued(root));
  }

  #enqueued(root: QueuedRootExecution): EnqueueRootOutcome {
    const { rootQueue, treeFences } = this.database;
    if (treeFences.get(treeKeyOf(root.tenantId, root.executionId))?.erasedAt !== undefined)
      return { kind: "erased" };
    const key = treeKeyOf(root.tenantId, root.executionId);
    const same = rootQueue.get(key);
    if (same !== undefined) return same.erased === true ? { kind: "erased" } : { kind: "replayed", row: same };
    if (root.idempotencyKeyDigest !== undefined) {
      const found = this.#keyed(root);
      if (found !== undefined) return found;
    }
    const row: QueuedRootExecution = {
      ...root,
      status: ExecutionRecordStatus.Queued,
      instanceId: undefined,
      claimedAt: undefined,
      endedAt: undefined,
    };
    rootQueue.set(key, row);
    for (const wake of this.database.rootQueueWatchers) wake();
    return { kind: "enqueued", row };
  }

  /** The outcome of a business key a stored row holds; a key that ran out is cleared on its row, and is none. */
  #keyed(root: QueuedRootExecution): EnqueueRootOutcome | undefined {
    const now = this.clock.now();
    for (const [key, stored] of this.database.rootQueue) {
      if (!sameKey(stored, root)) continue;
      if (isKeyExpired(stored, now)) {
        this.database.rootQueue.set(key, withoutKey(stored));
        continue;
      }
      // an erased root's row — tombstoned, or its tree's fence already erased — is refused, never replayed
      if (stored.erased === true || this.#isTreeErased(stored)) return { kind: "erased" };
      return sameFingerprint(stored, root)
        ? { kind: "replayed", row: stored }
        : { kind: "conflict" };
    }
    return undefined;
  }

  #isTreeErased(root: QueuedRootExecution): boolean {
    const fence = this.database.treeFences.get(treeKeyOf(root.tenantId, root.executionId));
    return fence?.erasedAt !== undefined;
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined> {
    return Promise.resolve(this.database.rootQueue.get(treeKeyOf(tenantId, executionId)));
  }

  claimNextQueued(eligibility?: RootClaimEligibility): Promise<QueuedRootExecution | undefined> {
    return stepOf(() => {
      const [first] = [...this.database.rootQueue.values()]
        .filter((root) => isClaimable(root, eligibility))
        .sort(rootClaimOrder);
      if (first === undefined) return undefined;
      const claimed = claimedRoot(first, this.applicationContext.instanceId, this.clock.now());
      this.database.rootQueue.set(treeKeyOf(first.tenantId, first.executionId), claimed);
      return claimed;
    });
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    return stepOf(() => {
      const key = treeKeyOf(tenantId, executionId);
      const stored = this.database.rootQueue.get(key);
      if (
        stored?.status !== ExecutionRecordStatus.Running ||
        stored.claimedAt?.getTime() !== claimedAt.getTime()
      )
        return false;
      this.database.rootQueue.set(key, {
        ...stored,
        status: ExecutionRecordStatus.Queued,
        instanceId: undefined,
        claimedAt: undefined,
      });
      for (const wake of this.database.rootQueueWatchers) wake();
      return true;
    });
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return stepOf(() => {
      const key = treeKeyOf(tenantId, executionId);
      const stored = this.database.rootQueue.get(key);
      if (
        stored?.status !== ExecutionRecordStatus.Running ||
        stored.instanceId !== this.applicationContext.instanceId
      )
        return false;
      this.database.rootQueue.set(key, { ...stored, status, endedAt: this.clock.now() });
      return true;
    });
  }

  withdrawQueuedByThread(
    tenantId: string,
    threadId: string,
  ): Promise<readonly QueuedRootExecution[]> {
    return stepOf(() =>
      [...this.database.rootQueue.values()]
        .filter(
          (root) =>
            root.tenantId === tenantId &&
            root.threadId === threadId &&
            root.status === ExecutionRecordStatus.Queued,
        )
        .map((root) => this.#withdrawn(root)),
    );
  }

  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return stepOf(() => {
      const stored = this.database.rootQueue.get(treeKeyOf(tenantId, executionId));
      if (stored?.status !== ExecutionRecordStatus.Queued) return false;
      this.#withdrawn(stored);
      return true;
    });
  }

  /** Removes a queued row — or, with a business key, keeps it `Cancelled` with no payload; the row as it was. */
  #withdrawn(root: QueuedRootExecution): QueuedRootExecution {
    const key = treeKeyOf(root.tenantId, root.executionId);
    if (root.idempotencyKeyDigest === undefined) this.database.rootQueue.delete(key);
    else
      this.database.rootQueue.set(key, {
        ...root,
        status: ExecutionRecordStatus.Cancelled,
        payload: null,
        endedAt: this.clock.now(),
      });
    return root;
  }

  releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    return stepOf(() => {
      let count = 0;
      for (const [key, root] of [...this.database.rootQueue]) {
        if (root.experimentId !== experimentId || root.status !== ExecutionRecordStatus.Queued)
          continue;
        count += 1;
        if (root.isShadowDryRun === true) this.database.rootQueue.delete(key);
        else this.database.rootQueue.set(key, { ...root, targetBuildId: undefined });
      }
      return count;
    });
  }

  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    const running = [...this.database.rootQueue.entries()]
      .filter(([key, root]) => root.status === ExecutionRecordStatus.Running && key > (after ?? ""))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const page = running.slice(0, limit);
    const last = page.at(-1);
    return Promise.resolve({
      items: page.map(([, root]) => root),
      ...(running.length > limit && last !== undefined ? { nextCursor: last[0] } : {}),
    });
  }

  deleteExpiredBefore(cutoff: Date): Promise<number> {
    return stepOf(() => {
      let count = 0;
      for (const [key, root] of [...this.database.rootQueue]) {
        const isEnded = root.endedAt !== undefined && root.endedAt.getTime() < cutoff.getTime();
        const isKept =
          root.idempotencyKeyDigest !== undefined && !isKeyExpired(root, cutoff);
        if (!isEnded || isKept) continue;
        this.database.rootQueue.delete(key);
        count += 1;
      }
      return count;
    });
  }

  countByStatus(): Promise<RootExecutionQueueCounts> {
    return Promise.resolve(rootCountsOf(this.database.rootQueue.values()));
  }

  override watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    this.database.rootQueueWatchers.add(onQueued);
    return Promise.resolve({
      close: () => {
        this.database.rootQueueWatchers.delete(onQueued);
        return Promise.resolve();
      },
    });
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedRootQueue);
}
