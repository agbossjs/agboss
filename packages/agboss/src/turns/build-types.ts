/**
 * The build and snapshot store of the records (#1465, ADR-0043): which build wrote what an execution rests
 * under, in what order the builds came, which are alive, and the resume snapshot each one saved. It subsumes the
 * config versions of 0.1.1 (`agboss_config_versions` is gone: the builds table carries each workflow's config hash and
 * the registration reports the drift) — the two tables `agboss_snapshots` and `agboss_builds`, the liveness rows and the
 * identity each execution record names. The turn module knows no more of a snapshot than its text.
 */

/** One build as an execution names it: the manifest hash, the compatibility facts' hash, the store's rank. */
export interface BuildRef {
  readonly buildId: string;
  readonly snapshotHash: string;
  /** Monotonic per application and `buildId`; a rollback's `activate` moves it to `MAX + 1`. */
  readonly buildSequence: number;
}

/** The version and the config hash of one workflow of a build: what a version bump is checked against. */
export interface BuildWorkflowConfig {
  readonly version: string;
  readonly configHash: string;
}

/** A build the application registered, as an operator or a worker lists it: its rank and when it first registered. */
export interface ListedBuild extends BuildRef {
  /** The `Clock`'s ms of its first registration (`agboss_builds.registered_at`). */
  readonly registeredAt: number;
}

/** A build saving its snapshot and taking its rank. */
export interface BuildRegistration {
  readonly application: string;
  readonly buildId: string;
  readonly snapshotHash: string;
  readonly snapshotFormatVersion: number;
  /** The snapshot as JSON text, stored once per `snapshotHash`. */
  readonly payload: string;
  /** Each workflow's `(version, configHash)`, by workflow name: kept on the build, where the drift of a version is read. */
  readonly workflowConfigs: Readonly<Record<string, BuildWorkflowConfig>>;
}

/** The snapshot of a build that already registered, as `ensureSnapshot` saves it again. */
export type SnapshotRegistration = Pick<
  BuildRegistration,
  "application" | "snapshotHash" | "snapshotFormatVersion" | "payload"
>;

/** A workflow whose version another build of the application registered with a different config hash: a change without a version bump. */
export interface BuildDrift {
  readonly workflow: string;
  readonly version: string;
  readonly configHash: string;
}

/** The rank a registered build took; `isNew` when this was its first registration; the drift of its workflows' versions. */
export interface RegisteredBuild extends BuildRef {
  readonly isNew: boolean;
  /** The workflows of this registration whose `(workflow, version)` another build of the application registered with another `configHash`. */
  readonly drift: readonly BuildDrift[];
}

/** An instance renewing its liveness row. */
export interface BuildBeat {
  readonly application: string;
  readonly instanceId: string;
  readonly buildId: string;
  readonly snapshotHash: string;
  /** The `Clock`'s ms. */
  readonly at: number;
  /**
   * Whether the instance runs the background duties (#1614): `false` for an `Api` instance, whose row keeps its
   * build's snapshot alive but is no live worker — `liveBuilds` counts only workers. Default `true`.
   */
  readonly isWorker?: boolean | undefined;
  /**
   * Whether the instance is a canary (#1665): a worker of what is pinned to its build, which `liveBuilds` counts among the build's
   * `canaryInstances` too. Written by every beat: an instance that comes back without it is a primary. Default `false`.
   */
  readonly isCanary?: boolean | undefined;
  /**
   * The profiles of the experiments' variants the instance tried to run and cannot (#1665), each once: a key or a file is missing on it.
   * Written by every beat: one it can run again is no longer in it. One it never tried is not in it. Default none.
   */
  readonly unavailableProfiles?: readonly string[] | undefined;
}

/** A build with an instance alive. */
export interface LiveBuild extends BuildRef {
  /** Its workers alive, the canaries among them. */
  readonly instances: number;
  /** How many of `instances` are canaries (#1665): a build all of whose workers are takes nothing that is not pinned to it. */
  readonly canaryInstances: number;
  /**
   * The profiles some of its workers alive cannot run (#1665), by name, each with how many of them said so at their last beat and how
   * many of those are canaries; absent when none said so.
   */
  readonly unavailableProfiles?:
    | readonly {
        readonly profile: string;
        readonly instances: number;
        readonly canaryInstances: number;
      }[]
    | undefined;
}

/** A snapshot the store holds. */
export interface StoredSnapshot {
  readonly snapshotHash: string;
  readonly snapshotFormatVersion: number;
  readonly payload: string;
}

/** What an execution record names of the builds: the one that started it and the one that took it last. */
export interface ExecutionBuild {
  readonly application: string;
  readonly started: BuildRef;
  readonly latest: BuildRef;
  readonly unattestedReason?: string | undefined;
}

/** A build taking an execution (its start, a resume, a recovery). */
export interface BuildStamp {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly application: string;
  readonly build: BuildRef;
  readonly unattestedReason?: string | undefined;
  /**
   * The token of the root's lease the stamping instance holds (#1614). The store checks it in the stamp's own transaction:
   * unless the tree's lease row has this token, held and not expired → `ExecutionError.Fenced`, nothing written; no row
   * refuses as well. Absent where no instance holds the execution yet (`app.enqueue`, an execution run on its own), and in
   * an application whose lease store declares another `backend` than its records.
   */
  readonly leaseToken?: number | undefined;
}

/** Throws unless the lease of a tree is held at `token` (#1614): what a turn store asks inside its stamp's transaction. */
export type StampFence = (
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  token: number,
) => void;

/** Whether the stamp took: a build of a lower rank never replaces the identity of a higher one. */
export interface StampOutcome {
  readonly isStamped: boolean;
  readonly latest: BuildRef;
}

/** The resting executions on an older snapshot or a higher rank than any live build, a page at a time. */
export interface StrandedQuery {
  readonly application: string;
  /** The snapshot hashes of the builds alive now. */
  readonly liveSnapshotHashes: readonly string[];
  /** The highest rank among them. */
  readonly highestLiveSequence: number;
  readonly limit: number;
  /** The `next` of the previous page. */
  readonly after?: string | undefined;
}

/** One resting root a build may not be able to continue. */
export interface RestingRoot {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly latest: BuildRef;
}

/** A page of resting roots. */
export interface RestingRootPage {
  readonly items: readonly RestingRoot[];
  readonly next?: string | undefined;
}

/** How many executions rest under a snapshot, by status (`paused` includes the held). */
export interface RestingCount {
  readonly snapshotHash: string;
  readonly status: "paused" | "running";
  readonly count: number;
}

/** What a page of the build identities without a record is read by. */
export interface UnrecordedBuildQuery {
  readonly application: string;
  /** How many build identities the page looks at, found or not: it bounds the work of one call. */
  readonly limit: number;
  /** `next` of the page before. */
  readonly after?: string | undefined;
}

/** What a page found — maybe nothing —, and where the next one starts: behind the last row looked at; none after the last page. */
export interface UnrecordedBuildPage {
  readonly items: readonly { readonly tenantId: string; readonly rootExecutionId: string }[];
  readonly next?: string | undefined;
}

/** The store of builds, snapshots and the identity of the build each execution rests under. */
export interface BuildStore {
  /** Saves the snapshot once and gives the build its rank; the same `buildId` registered again keeps its rank. */
  readonly registerBuild: (registration: BuildRegistration) => Promise<RegisteredBuild>;
  /** A rollback: moves a registered build's rank to `MAX + 1`; `undefined` when the build is not registered. */
  readonly activateBuild: (application: string, buildId: string) => Promise<BuildRef | undefined>;
  /** Renews the instance's liveness row; the rank its build has now. */
  readonly heartbeatBuild: (beat: BuildBeat) => Promise<number>;
  /** An instance that stops removes its liveness row: the build of a deployment's old instances is dead at once, not after the TTL. */
  readonly retireInstance: (application: string, instanceId: string) => Promise<void>;
  /** The builds with a worker instance (#1614: `isWorker`, not an `Api` one) whose last beat is at or after `since` (ms). */
  readonly liveBuilds: (application: string, since: number) => Promise<readonly LiveBuild[]>;
  /** Every build the application registered, by rank from the lowest, with when it registered: what an operator reads to name the build a rollback activates. */
  readonly listBuilds: (application: string) => Promise<readonly ListedBuild[]>;
  /** The rank of a registered build; `undefined` when it is not. */
  readonly buildSequenceOf: (application: string, buildId: string) => Promise<number | undefined>;
  readonly findSnapshot: (
    application: string,
    snapshotHash: string,
  ) => Promise<StoredSnapshot | undefined>;
  /**
   * Saves the snapshot when it is absent and nothing else (no rank moves): called once a row that names it is committed. It waits
   * for a sweep of the application in progress, which may have looked at the queues before that row was there and not have
   * committed its removal yet: a plain read would still see the snapshot. A store with shared locks takes the sweep's lock
   * shared here and exclusively in `sweepSnapshots`, before it reads: the calls of this method never wait for each other.
   */
  readonly ensureSnapshot: (snapshot: SnapshotRegistration) => Promise<void>;
  /** Every snapshot the application has saved, by hash. */
  readonly listSnapshots: (application: string) => Promise<readonly StoredSnapshot[]>;
  /**
   * A build takes an execution: written on the first stamp as started and latest, then as latest while the rank is not lower.
   * It throws `ExecutionError.Erased` (`erasedWriteOf`) and writes nothing once the tree `(tenantId, rootExecutionId)` has
   * `erased_at` (#1609): the first thing its transaction does, but for the lock of the lease row, is seed the tree's fence row when it is absent, lock it by its
   * key alone (`FOR SHARE`; on MongoDB an upsert that changes a field of it every time, run again on a `WriteConflict`), then test `erased_at` in the
   * row returned, as `ExecutionRecordRepository.createThread` says.
   * A `leaseToken` that is not held is then refused with `ExecutionError.Fenced` (#1614): an erased tree's refusal comes before it. That
   * is the order of the answers, not of the locks: with a `leaseToken`, a store that waits for locks takes the lease row first and the
   * fence row after it, as a fenced effect does, reads the time once it has both, and judges then.
   */
  readonly stampExecution: (stamp: BuildStamp) => Promise<StampOutcome>;
  readonly executionBuild: (
    tenantId: string,
    rootExecutionId: string,
  ) => Promise<ExecutionBuild | undefined>;
  /** The resting roots whose snapshot no live build has, or whose rank is above the highest live one. */
  readonly strandedRoots: (query: StrandedQuery) => Promise<RestingRootPage>;
  /** The executions resting (`paused`, `running`) under each snapshot. */
  readonly restingCounts: (application: string) => Promise<readonly RestingCount[]>;
  /**
   * Removes the snapshots no instance alive since `since`, no resting execution and no `Queued` or `Running` row of the root and
   * child queues names (a root waits under the build that queued it, and a later build reads that snapshot to claim it);
   * serialised against a start and against `ensureSnapshot`, from its first read to its commit. The number removed.
   */
  readonly sweepSnapshots: (application: string, since: number) => Promise<number>;
  /**
   * Removes the build identity each of the ended trees rested under (#1661, `agboss_execution_builds`): the caller
   * (the retention sweep) has decided the trees are over and past their horizon. The number of rows removed.
   */
  readonly forgetExecutionBuilds: (
    trees: readonly { readonly tenantId: string; readonly rootExecutionId: string }[],
  ) => Promise<number>;
  /**
   * The build identities of the application whose root has no record any more (#1689), page after page by tenant and root: among
   * them is one whose tree's fence row a sweep collected and then died, before it forgot the build. A page looks at
   * `limit` rows at most, so it may be empty and still carry `next`. Optional: a store without it keeps such a row.
   */
  readonly unrecordedBuilds?: (query: UnrecordedBuildQuery) => Promise<UnrecordedBuildPage>;
}
