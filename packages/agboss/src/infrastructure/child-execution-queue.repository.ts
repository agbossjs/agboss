import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";
import { stepOf } from "./in-memory-step.js";
import { erasing, erasedChildQueue, childQueueProbe } from "./in-memory-erase.js";
import { CHILD_EXECUTION_QUEUE_DATA_MAP } from "./service-data-maps.js";
import { ChildPlacement } from "../flow/child-placement.js";
import { Injectable } from "../components/decorators.js";
import { ApplicationContext, applicationContextAs } from "../flow/context/application-context.js";
import { Clock, RUNTIME_CLOCK } from "./clock.js";
import { ExecutionRecordStatus } from "./execution-record.repository.js";
import {
  canRequeue,
  claimedRow,
  generalClaimable,
  isolatedClaimable,
  queueCountsOf,
} from "./child-queue-order.js";
import { mayClaim, type ChildClaimEligibility } from "./child-claim.js";
import type {
  ChildExecutionEnd,
  ChildExecutionQueueCounts,
  ChildExecutionQueueWatch,
} from "./child-queue-results.js";

export type { ChildExecutionEnd, ChildExecutionQueueCounts, ChildExecutionQueueWatch };
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";

/** One queued child execution, as the queue keeps it (#333 PR 2). */
export interface QueuedChildExecution {
  /** The tenant of its tree. */
  readonly tenantId: string;
  /** The child's own execution id. */
  readonly executionId: string;
  /** The root of its tree. */
  readonly rootExecutionId: string;
  /** The execution that launched it. */
  readonly parentExecutionId: string;
  /** The application's workflow whose tree it is (its root's): how a worker finds the child's graph. */
  readonly rootWorkflow: string;
  /** The child workflow's `name`. */
  readonly workflow: string;
  /** Its level in the tree, from 2: the deepest are claimed first. */
  readonly depth: number;
  /** `Queued` → `Running` (claimed) → `Paused` (waiting for an answer) or `Answered` / `Failed`. */
  readonly status: ExecutionRecordStatus;
  /** What the worker runs it with (framework data, JSON): its first state, thread and parents. */
  readonly run: string;
  /** When its parent queued it (the framework's clock). */
  readonly queuedAt: Date;
  /** The instance that claimed it (`applicationContext.instanceId`). */
  readonly instanceId?: string | undefined;
  /** When it was claimed. */
  readonly claimedAt?: Date | undefined;
  /** When it ended. */
  readonly endedAt?: Date | undefined;
  /** A failed child's error (framework data, JSON: the names, codes and messages of its chain). */
  readonly failure?: string | undefined;
  /** Where it runs (#1286); absent = any worker claims it. An `IsolatedWorker` row is never claimed by the general workers. */
  readonly placement?: ChildPlacement | undefined;
  /**
   * The instance that must not claim it (#1286, `OtherWorker`): the one that queued it. A claim by this
   * instance skips the row; kept across a requeue.
   */
  readonly excludeInstanceId?: string | undefined;
  /**
   * The build that queued it (#1465, ADR-0043): its `buildId`, the hash of its resume snapshot, its rank, and where the
   * child was launched from — `entryKey`, `"${rootWorkflow}:${parentWorkflow}:${launchingNode}"`. A claim by another build
   * takes the row only when it may continue it (`ChildClaimEligibility`). Absent on a row queued by an instance that
   * has no build (a store of its own written before the build store): it is claimed as before.
   */
  readonly buildId?: string | undefined;
  readonly snapshotHash?: string | undefined;
  readonly buildSequence?: number | undefined;
  readonly entryKey?: string | undefined;
}

/**
 * Infrastructure (#333 PR 2, ADR-0022): the queue of child executions launched with
 * a queued `placement`. The parent's node saves its child here and waits; any
 * instance of the application with a free step slot (#332) claims the first queued child —
 * atomically, so of two instances exactly one gets it — runs it on its own checkpoint thread and
 * completes the row; the parent's tree then goes on. Keyed by `(tenantId, executionId)`; a tree's
 * rows are removed when its root ends. Listed only in `@Application({ providers })`; the built-in
 * default is in memory (one instance claims its own children — `[application.in-memory-child-queue]`).
 * Your own `extends ChildExecutionQueueRepository`; time comes from the framework's clock.
 */
export abstract class ChildExecutionQueueRepository {
  /**
   * Whether the store answers (#300): resolves when it is reachable, rejects with why not. One fast
   * round trip, never a scan.
   */
  abstract ping(): Promise<void>;
  /** Saves a `Queued` child unless its id is already queued; `true` when this call saved it. */
  abstract saveIfAbsent(child: QueuedChildExecution): Promise<boolean>;
  /** The child by its tenant and id; `undefined` when it is not (or no longer) queued. */
  abstract findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined>;
  /**
   * Claims the first `Queued` child — the deepest first, then the longest waiting — for this
   * instance: `Running`, with its `instanceId` and `claimedAt`. Atomic: a child is claimed once.
   * Skips a row whose `excludeInstanceId` is this instance (`OtherWorker`, #1286) and a row whose
   * `placement` is `IsolatedWorker` (its own process claims it, #1286b). With `eligibility` (#1465) it skips every
   * row the claiming build may not continue — in the same atomic step, so of two builds the one that may takes it.
   */
  abstract claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined>;
  /**
   * The `Queued` children with `placement` `IsolatedWorker`, the deepest first, then the longest
   * waiting, at most `limit` (#1286b): what an instance's supervisor forks a process for. A read —
   * nothing is claimed.
   */
  abstract findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
  ): Promise<readonly QueuedChildExecution[]>;
  /**
   * The targeted claim of an `IsolatedWorker` child (#1286b): claims that one child for this instance
   * — `Running`, with its `instanceId` and `claimedAt` — when it is `Queued` and its `placement` is
   * `IsolatedWorker`; `undefined` otherwise. Atomic like the general claim: of two forks of one child
   * exactly one gets it. With `eligibility` (#1465) a child the claiming build may not continue is not claimed.
   */
  abstract claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined>;
  /**
   * Ends a child this instance claimed (`Running`, its `instanceId`); `false` when it is not this
   * instance's running child (its tree ended and its rows were removed).
   */
  abstract completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean>;
  /**
   * Withdraws a child that is still `Queued`: removes its row, atomically — a claim and a
   * withdrawal of one row never both win (#1286a). `true` when this call removed it; `false` when it
   * is not `Queued` (an instance claimed it, or it ended or was removed): its parent then waits for
   * it as for any claimed child. Called when an `OtherWorker` child waited past `childClaimTimeout`,
   * so a worker that comes later never runs a child its parent gave up on.
   */
  abstract withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean>;
  /** Removes every queued child of a tree (its root ended). */
  abstract deleteAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<void>;
  /**
   * How many children are `Queued` and `Running` over every tenant and tree, and when the
   * longest-waiting queued one was queued (#485) — one round trip (an aggregate, never a read per
   * tree); every instance reads the same.
   */
  abstract countByStatus(): Promise<ChildExecutionQueueCounts>;
  /**
   * Wakes this instance's claimer soon after a child is queued by any instance, in any process
   * (#777) — PostgreSQL's `LISTEN` / `NOTIFY`, a MongoDB change stream. `onQueued` is a hint: it
   * names no child, the claimer still claims, and a wake-up lost (a dropped connection, a
   * notification never delivered) costs at most one sweep (every 30 s), which claims every queued
   * child anyway. A watch is idle while nothing is queued, and once its connection is back it calls
   * `onQueued` once (a child may have been queued meanwhile). Called once per instance when it
   * starts (again at the next sweep if it rejects). Optional: a store without it is never woken —
   * a child queued in this process wakes the claimer at once, any other at the sweep.
   */
  watchQueued?(onQueued: () => void): Promise<ChildExecutionQueueWatch>;
}

/**
 * The built-in default: the queue in this instance's memory — every operation is one synchronous
 * step, so it is atomic. The instances of one test share it (`testWith(App, { instances: 2 })`).
 */
@Injectable({ deps: [RUNTIME_CLOCK, ApplicationContext, IN_MEMORY_DATABASE] })
export class InMemoryChildExecutionQueueRepository extends ChildExecutionQueueRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap = CHILD_EXECUTION_QUEUE_DATA_MAP;

  constructor(
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
    private readonly database: InMemoryDatabase,
  ) {
    super();
  }

  /** The same queue as another instance sees it: the virtual worker of an eval attempt (#884) claims through it. */
  asWorker(instanceId: string): InMemoryChildExecutionQueueRepository {
    const context = applicationContextAs(this.applicationContext, instanceId);
    return new InMemoryChildExecutionQueueRepository(this.clock, context, this.database);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  saveIfAbsent(child: QueuedChildExecution): Promise<boolean> {
    return stepOf(() => this.#saved(child));
  }

  #saved(child: QueuedChildExecution): boolean {
    refusedIfErasedInMemory(this.database, child, "saveQueuedChild");
    const key = treeKeyOf(child.tenantId, child.executionId);
    const stored = this.database.childQueue.get(key);
    if (stored !== undefined && !canRequeue(stored, child)) return false;
    this.database.childQueue.set(key, {
      ...child,
      status: ExecutionRecordStatus.Queued,
      instanceId: undefined,
      claimedAt: undefined,
      endedAt: undefined,
      failure: undefined,
    });
    return true;
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined> {
    return Promise.resolve(this.database.childQueue.get(treeKeyOf(tenantId, executionId)));
  }

  claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const [first] = generalClaimable(
      this.database.childQueue.values(),
      this.applicationContext.instanceId,
      eligibility,
    );
    if (first === undefined) return Promise.resolve(undefined);
    const claimed = claimedRow(first, this.applicationContext.instanceId, this.clock.now());
    this.database.childQueue.set(treeKeyOf(first.tenantId, first.executionId), claimed);
    return Promise.resolve(claimed);
  }

  findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
  ): Promise<readonly QueuedChildExecution[]> {
    const found = isolatedClaimable(this.database.childQueue.values(), eligibility);
    return Promise.resolve(found.slice(0, limit));
  }

  claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const key = treeKeyOf(tenantId, executionId);
    const stored = this.database.childQueue.get(key);
    if (
      stored?.status !== ExecutionRecordStatus.Queued ||
      stored.placement !== ChildPlacement.IsolatedWorker ||
      !mayClaim(stored, eligibility)
    )
      return Promise.resolve(undefined);
    const claimed = claimedRow(stored, this.applicationContext.instanceId, this.clock.now());
    this.database.childQueue.set(key, claimed);
    return Promise.resolve(claimed);
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean> {
    const key = treeKeyOf(tenantId, executionId);
    const stored = this.database.childQueue.get(key);
    const isOwn =
      stored?.status === ExecutionRecordStatus.Running &&
      stored.instanceId === this.applicationContext.instanceId;
    if (stored === undefined || !isOwn) return Promise.resolve(false);
    this.database.childQueue.set(key, {
      ...stored,
      status: end.status,
      endedAt: this.clock.now(),
      failure: end.failure,
    });
    return Promise.resolve(true);
  }

  withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean> {
    const key = treeKeyOf(tenantId, executionId);
    if (this.database.childQueue.get(key)?.status !== ExecutionRecordStatus.Queued)
      return Promise.resolve(false);
    this.database.childQueue.delete(key);
    return Promise.resolve(true);
  }

  deleteAllByTenantIdAndRootExecutionId(tenantId: string, rootExecutionId: string): Promise<void> {
    for (const [key, child] of this.database.childQueue)
      if (child.tenantId === tenantId && child.rootExecutionId === rootExecutionId)
        this.database.childQueue.delete(key);
    return Promise.resolve();
  }

  countByStatus(): Promise<ChildExecutionQueueCounts> {
    return Promise.resolve(queueCountsOf(this.database.childQueue.values()));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedChildQueue);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = childQueueProbe(() => this.database);
}
