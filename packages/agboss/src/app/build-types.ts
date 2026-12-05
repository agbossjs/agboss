/**
 * What `app.exportLiveSnapshots` and `app.activateBuild` take and give (#1465, ADR-0043): the operator's two calls over
 * the builds an application has registered in its store, the ones behind `agboss snapshots export` and
 * `agboss snapshots activate --build <buildId>`. They name builds, snapshots and counts — never a value of an execution.
 */

/** One build of the application as the store ranks it. */
export interface ExportedBuild {
  /** The manifest hash of an attested build, else the hash of its snapshot and config hashes. */
  readonly buildId: string;
  /** Its rank: a higher one took an execution later; a rollback's `activateBuild` moves it to the top. */
  readonly buildSequence: number;
  /** Whether an instance of it beat within the liveness window. */
  readonly isLive: boolean;
}

/** How many executions rest at one point of a snapshot. */
export interface RestingCountAt {
  readonly workflow: string;
  readonly node: string;
  readonly count: number;
}

/** One resume snapshot the store holds, the builds that carry it and the executions resting under it. */
export interface ExportedSnapshot {
  readonly snapshotHash: string;
  /** The snapshot as `agboss describe --json` carries its facts: `snapshotFormatVersion`, `application`, `workflows`. */
  readonly snapshot: Readonly<Record<string, unknown>>;
  /** The builds with this snapshot, by rank. */
  readonly builds: readonly ExportedBuild[];
  /** The pauses that rest under it, by `workflow` and `node`; none for a snapshot only a live build carries. */
  readonly resting: readonly RestingCountAt[];
}

/** The snapshots of an application's store: what `agboss check --against <file>` reads before a deployment. */
export interface LiveSnapshotsExport {
  readonly application: string;
  readonly snapshots: readonly ExportedSnapshot[];
}

/** What `app.activateBuild` is asked. */
export interface ActivateBuildCommand {
  /** A build of the application, by the `buildId` `exportLiveSnapshots` or `app.listHeld` shows. */
  readonly buildId: string;
  /** Changes nothing: says which rank the build would take. */
  readonly dryRun?: boolean;
}

/** What `app.activateBuild` did. */
export interface BuildActivation {
  readonly buildId: string;
  readonly dryRun: boolean;
  /** Whether the application has registered this build; when it has not, nothing was changed. */
  readonly isRegistered: boolean;
  /** The rank the build had before. */
  readonly previousSequence?: number;
  /** The rank it took, or in a dry run the one it would take (the highest, plus one). */
  readonly buildSequence?: number;
}

/** `app.exportLiveSnapshots` and `app.activateBuild` — members of `App`. */
export interface BuildCommands {
  /**
   * Every resume snapshot the application's store holds (#1465, ADR-0043) — those a build alive carries, and those an
   * execution or a queued child rests under — each with its builds by rank and the number of pauses resting at each
   * of its points. A read: it starts and changes nothing. `agboss check --against <file>` reads it, so the check runs
   * against what production holds. Rejects with `build.store-unavailable` when the records are a store of its own
   * that has no build store.
   */
  exportLiveSnapshots(): Promise<LiveSnapshotsExport>;
  /**
   * A rollback (#1465, ADR-0043): gives a registered build the highest rank, so that its instances may continue what
   * the build that took it last holds, and a lift of what no build could continue (`app.liftHold`) is accepted. The
   * build is named by its `buildId`; one the application never registered is reported (`isRegistered: false`) and
   * nothing changes. With `dryRun` nothing changes either.
   */
  activateBuild(command: ActivateBuildCommand): Promise<BuildActivation>;
}
