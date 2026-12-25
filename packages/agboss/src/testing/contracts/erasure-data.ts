import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { ExecutionStreamRepository } from "../../infrastructure/execution-stream.repository.js";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import type { ExecutionTreeRepository } from "../../infrastructure/execution-tree.repository.js";
import type { A2ADirectMessageRepository } from "../../infrastructure/a2a-direct-message.repository.js";
import type { A2ATaskRepository } from "../../infrastructure/a2a-task.repository.js";
import type { FencedEffectRepository } from "../../infrastructure/fenced-effect.repository.js";
import type { ExperimentRepository } from "../../infrastructure/experiment.repository.js";
import type { FileRepository } from "../../infrastructure/file.repository.js";
import type { MeshRequestRepository } from "../../infrastructure/mesh-request.repository.js";
import type { OutboundCallRepository } from "../../infrastructure/outbound-call.repository.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { StoreInstanceContext } from "./instance-context.js";

/**
 * What the erasure contract (#1472) asks of a store set: the stores of ONE backing store, and a reader of its raw rows. The
 * names are the ones the engine of `app.eraseData` reaches the stores by; a set gives the ones it has (a set of
 * coordination stores gives its lease store and its queue), and the contract proves exactly those. A cluster lease store
 * (`ClusterExecutionLeaseRepository`, #1596) is the one store that spans two backends: its fence rows — an erasure's marks,
 * an operator's pending directive — are the database's, so its world reads the rows of both, and the contract declares the
 * database store's data map (`databaseDataMap()`) beside the cluster store's own.
 */

/**
 * The stores a world has, over one backing store (a cluster lease store: its cluster and the database it hands its fence
 * rows to, #1596). Only the lease store is required: it holds the jobs and the fences.
 */
export interface ErasureStores {
  readonly leases: ExecutionLeaseRepository;
  readonly records?: ExecutionRecordRepository;
  readonly pausedExecutions?: PausedExecutionRepository;
  readonly executionTrees?: ExecutionTreeRepository;
  readonly checkpointer?: BaseCheckpointSaver;
  readonly meshRequests?: MeshRequestRepository;
  readonly a2aTasks?: A2ATaskRepository;
  readonly a2aFiles?: FileRepository;
  readonly a2aDirectMessages?: A2ADirectMessageRepository;
  readonly executionHistory?: ExecutionHistoryRepository;
  readonly childQueue?: ChildExecutionQueueRepository;
  readonly rootQueue?: RootExecutionQueueRepository;
  readonly reflectionRollups?: ReflectionRollupRepository;
  readonly executionStreams?: ExecutionStreamRepository;
  /** The experiments and their sticky pins (#1665): a pin names a thread, an owner or a tenant. */
  readonly experiments?: ExperimentRepository;
  readonly schedules?: ScheduleRepository;
  readonly fencedEffects?: FencedEffectRepository;
  readonly outboundCalls?: OutboundCallRepository;
}

/**
 * One row as the backend holds it, not as the store's API gives it back: the collection (table, MongoDB collection,
 * Redis key family) it is in, and the text of each of its columns (a blob as its text; a JSON value as its text).
 */
export interface RawRow {
  readonly collection: string;
  readonly cells: Readonly<Record<string, string>>;
}

/** Holds the store's own sweep of the snapshots open. */
export interface SnapshotSweepHold {
  /** Starts `records.builds.sweepSnapshots(application, since)` and resolves once it has read the queues, its removal not committed. */
  hold(application: string, since: number): Promise<HeldSnapshotSweep>;
}

/** A sweep of the snapshots held between its read of the queues and its commit. */
export interface HeldSnapshotSweep {
  /** Resolves once another call of the stores waits for this sweep (its lock); a backend that makes nobody wait never resolves it. */
  blocked(): Promise<void>;
  /** Removes what the sweep found, and commits; how many. */
  commit(): Promise<number>;
}

/** The stores of one test and how to read what they hold. */
export interface ErasureWorld {
  readonly stores: ErasureStores;
  /**
   * Every row of every collection the stores keep, read from the backend itself, never through the stores — of each backend
   * they keep rows in: a cluster lease store's cluster keys and its database's fence rows (`agboss_tree_fences`, #1596).
   */
  rawRows(): Promise<readonly RawRow[]>;
  /**
   * How a sweep of the snapshots is held open for the case that queues a root meanwhile. A world with `records` and `rootQueue`
   * gives it, or declines it with the reason (the store does the whole sweep in one step), which the skipped case shows;
   * with neither the case fails.
   */
  readonly snapshotSweep?: SnapshotSweepHold | { readonly declined: string };
  /**
   * Writes `record`, a JSON value that is no call, in place of the stored record of each call of the tree with this name — in the
   * backend itself, leaving its other columns (#1843). Needed when the set has `outboundCalls`: the damaged-record cases fail without it.
   */
  damageOutboundCall?(
    call: { readonly tenantId: string; readonly rootExecutionId: string; readonly name: string },
    record: string,
  ): Promise<void>;
  /** After the test: close what the world opened. */
  close?(): void | Promise<void>;
}

/** The target of the erasure contract: how to build a world, and an empty backing store for each test. */
export interface ErasureContractTarget {
  /** Shown in the suite title: "PostgreSQL". */
  readonly name: string;
  /** Before each test: an empty backing store. */
  reset?(): void | Promise<void>;
  /** The set's stores over one backing store, built on the case's clocks and the instance's identity. */
  world(context: StoreInstanceContext): ErasureWorld | Promise<ErasureWorld>;
  /**
   * The raw-row columns of this backend the plan cannot reach through the stores' API, keyed `collection.column` by the
   * backend's own collection names (the data map's), each with the reason: reviewed, never silent. The contract's own
   * `UNPLANTABLE` names the SQLite collections; a backend whose collections are named otherwise lists its columns here.
   */
  readonly unplantable?: ReadonlyMap<string, string>;
  /**
   * The world's file store keeps its rows in a database and refuses a file saved for an erased tree (#1400): the contract
   * adds the frozen writer of `a2aFiles.save` to its late cases. The stores of one host and of a bucket have no fence: leave it out.
   */
  readonly fencesLateFiles?: boolean;
}

/** Every text a canary starts with: what the sweep looks for. */
export const CANARY_MARK = "canary~";

/** One planted value: where it was planted from (the store's API field) and the text. */
export interface Canary {
  /** Whose it is: `tenant/owner`, or `actor` for an actor's identity. */
  readonly subject: string;
  /** The store field it was written into: `pausedExecutions.pause.answer`. */
  readonly field: string;
  readonly text: string;
}

/** A tree of a tenant and an owner: the unit a canary belongs to. Two tenants share their owners' ids on purpose. */
export interface Subject {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly rootExecutionId: string;
  readonly threadId: string;
}

/** The subjects of the contract: two tenants, two owners each, the owners' ids the same in both. */
export const SUBJECTS: readonly Subject[] = ["t-a", "t-b"].flatMap((tenantId) =>
  ["o-1", "o-2"].map((ownerId) => ({
    tenantId,
    ownerId,
    rootExecutionId: `root-${tenantId}-${ownerId}`,
    threadId: `thread-${tenantId}-${ownerId}`,
  })),
);

/** The actors of the contract: two of each tenant (an id is a tenant's, never global). */
export const ACTORS: readonly { readonly tenantId: string; readonly actorId: string }[] = [
  { tenantId: "t-a", actorId: `${CANARY_MARK}actor~t-a~x~` },
  { tenantId: "t-a", actorId: `${CANARY_MARK}actor~t-a~y~` },
  { tenantId: "t-b", actorId: `${CANARY_MARK}actor~t-b~x~` },
  { tenantId: "t-b", actorId: `${CANARY_MARK}actor~t-b~y~` },
];

/** The ledger of what a plan planted: every canary has a subject and a field, and is looked up by either. */
export class CanaryLedger {
  /** Tells a later plan's canaries from the first's (`late~`: what a writer thawing after the erasure writes). */
  constructor(private readonly tag = "") {}

  readonly #planted: Canary[] = [];

  /** The canary text of `field` for `subject`, remembered. */
  of(subject: Subject | "actor", field: string): string {
    const who = subject === "actor" ? "actor" : `${subject.tenantId}/${subject.ownerId}`;
    const text = `${CANARY_MARK}${this.tag}${who.replace("/", "~")}~${field}~`;
    if (!this.#planted.some((one) => one.text === text))
      this.#planted.push({ subject: who, field, text });
    return text;
  }

  /** Every canary planted so far. */
  all(): readonly Canary[] {
    return this.#planted;
  }

  /** The canaries of `tenantId`'s `ownerId` (any owner: `undefined`). */
  ofSubject(tenantId: string, ownerId?: string): readonly Canary[] {
    return this.#planted.filter(
      (one) =>
        one.subject === `${tenantId}/${ownerId ?? ""}` ||
        (ownerId === undefined && one.subject.startsWith(`${tenantId}/`)),
    );
  }
}
