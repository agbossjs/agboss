/**
 * The build and snapshot store of the records (#1465, ADR-0043): which build wrote what an execution rests
 * under, in what order the builds came, which are alive, and the resume snapshot each one saved. It subsumes the
 * config versions of 0.1.1 — the two tables `agboss_snapshots` and `agboss_builds`, the liveness rows and the
 * identity each execution record names. The turn module knows no more of a snapshot than its text.
 */

/** One build as an execution names it: the manifest hash, the compatibility facts' hash, the store's rank. */
export interface BuildRef {
  readonly buildId: string;
  readonly snapshotHash: string;
  /** Monotonic per application and `buildId`; a rollback's `activate` moves it to `MAX + 1`. */
  readonly buildSequence: number;
}

/** A build saving its snapshot and taking its rank. */
export interface BuildRegistration {
  readonly application: string;
  readonly buildId: string;
  readonly snapshotHash: string;
  readonly snapshotFormatVersion: number;
  /** The snapshot as JSON text, stored once per `snapshotHash`. */
  readonly payload: string;
}

/** The rank a registered build took; `isNew` when this was its first registration. */
export interface RegisteredBuild extends BuildRef {
  readonly isNew: boolean;
}

/** An instance renewing its liveness row. */
export interface BuildBeat {
  readonly application: string;
  readonly instanceId: string;
  readonly buildId: string;
  readonly snapshotHash: string;
  /** The `Clock`'s ms. */
  readonly at: number;
}

/** A build with an instance alive. */
export interface LiveBuild extends BuildRef {
  readonly instances: number;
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
}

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
  /** The builds with an instance whose last beat is at or after `since` (ms). */
  readonly liveBuilds: (application: string, since: number) => Promise<readonly LiveBuild[]>;
  /** Every build the application registered, by rank from the lowest: what an operator reads to name the build a rollback activates. */
  readonly listBuilds: (application: string) => Promise<readonly BuildRef[]>;
  /** The rank of a registered build; `undefined` when it is not. */
  readonly buildSequenceOf: (application: string, buildId: string) => Promise<number | undefined>;
  readonly findSnapshot: (
    application: string,
    snapshotHash: string,
  ) => Promise<StoredSnapshot | undefined>;
  /** Every snapshot the application has saved, by hash. */
  readonly listSnapshots: (application: string) => Promise<readonly StoredSnapshot[]>;
  /** A build takes an execution: written on the first stamp as started and latest, then as latest while the rank is not lower. */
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
   * Removes the snapshots no instance alive since `since`, no resting execution and no queued child names;
   * serialised against a start. The number removed.
   */
  readonly sweepSnapshots: (application: string, since: number) => Promise<number>;
}
