import { ApplicationStoppingError } from "../core/errors.js";
import type { Clock } from "../infrastructure/clock.js";
import { heartbeatBuildRow, stampOwnBuild } from "./own-build-stamp.js";
import type { StampingLease } from "../run/build-stamp.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { isUnreadable, snapshotFromJson } from "../resume/resume-read.js";
import { SNAPSHOT_FORMAT_VERSION, type ResumeSnapshot } from "../resume/resume-snapshot.js";
import type {
  BuildDrift,
  BuildRef,
  BuildStore,
  StampOutcome,
  BuildWorkflowConfig,
  SnapshotRegistration,
} from "../turns/index.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { deploymentOf, type ApplicationDeployment } from "../application/deployment.js";
import { beatsLiveness, runsBackground, type ExecutionRole } from "./execution-role.js";

/**
 * The build this instance runs, as the store knows it (#1465, ADR-0043): its resume snapshot saved once, its rank, its
 * liveness row renewed, its identity stamped on the executions it starts or takes. Everything a decision to continue
 * another build's execution reads of this instance — its snapshot, its rank — is here; the decision is `resume-gate.ts`.
 */

/** An older rank is re-read from the store at most this often before an execution is refused for it. */
export const RANK_REFRESH_EVERY: Milliseconds = seconds(5);

/**
 * Why an instance with no registered build continues nothing (#1465, fail closed): with no rank there is no ADR-0043
 * decision to make, so it starts, takes, answers and recovers no execution.
 */
export const UNREGISTERED_BUILD =
  "this instance registers no build (an operator's read of the store, registersBuild: false): it starts and continues no execution";

/** What an instance knows of its own build before it registers. */
export interface OwnBuildSources {
  readonly application: string;
  readonly instanceId: string;
  /** The manifest hash of an attested build, else the hash of the snapshot and the workflows' config hashes. */
  readonly buildId: string;
  readonly snapshot: ResumeSnapshot;
  readonly snapshotHash: string;
  /** Why an unattested build started (ADR-0042); kept on the executions it starts. */
  readonly unattestedReason?: string | undefined;
  readonly records: BuildStore;
  /** `@Application({ deployment })` (#1465): the liveness row's interval and time to live, the scale-to-zero rules; the defaults when absent. */
  readonly deployment?: ApplicationDeployment | undefined;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  /** Whether the lease rows are on the records' database (#1614): then a stamp under a lease proves its token there. Default `false`. */
  readonly isLeaseProven?: boolean | undefined;
  /** `false`: the instance is an operator's read of the store, not a build: it registers nothing and is never alive. */
  readonly registers?: boolean | undefined;
  /** The instance's execution role (#1614): an `Ingress` registers its build but beats no liveness row; an `Api` beats one that is no worker's. Default `All`. */
  readonly role?: ExecutionRole | undefined;
  /** Whether the instance is a canary (#1665): its beat says so. Default `false`. */
  readonly isCanary?: boolean | undefined;
  /** Called each time an execution is left to a newer build for its snapshot's format (`agboss.instance.resume.skipped_newer_format`). */
  readonly onNewerFormat?: (() => void) | undefined;
  /** Called once per pause whose answer does not fit this build's form and is left to another (`agboss.instance.resume.skipped_answer`, #1614). */
  readonly onAnswerLeft?: (() => void) | undefined;
}

/** A stored snapshot as this build can read it. */
export type OldSnapshot =
  | { readonly kind: "snapshot"; readonly snapshot: ResumeSnapshot }
  | { readonly kind: "newer-format"; readonly format: number }
  | { readonly kind: "missing" };

/** A stored payload as a snapshot; text that is none (a damaged row) is a missing one: the decision fails closed. */
function readOld(format: number, payload: string): OldSnapshot {
  if (format > SNAPSHOT_FORMAT_VERSION) return { kind: "newer-format", format };
  try {
    const read = snapshotFromJson(JSON.parse(payload));
    return isUnreadable(read) ? { kind: "missing" } : { kind: "snapshot", snapshot: read };
  } catch {
    return { kind: "missing" };
  }
}

/** The instance's own build. */
export class OwnBuild {
  #ref: BuildRef | undefined;
  #beatAt = Number.NEGATIVE_INFINITY;
  #refreshedAt = Number.NEGATIVE_INFINITY;
  #isRetired = false;
  /** The profiles the last beat said this instance cannot run. */
  // Stryker disable next-line StringLiteral: equivalent: #beatAt starts at -Infinity so the first beat is always due and overwrites #said
  #said = "[]";
  #payload: string | undefined;
  readonly #olds = new Map<string, OldSnapshot>();

  /** The deployment this instance runs with: what it beats and judges liveness by. */
  readonly deployment: ApplicationDeployment;

  /** The profiles this instance cannot run now (#1665), told by its beat; set by the instance's experiments. */
  unavailableProfiles: () => readonly string[] = () => [];

  constructor(readonly sources: OwnBuildSources) {
    this.deployment = sources.deployment ?? deploymentOf(undefined);
  }

  /** An operator's read of the store: it registers no build, so it runs no worker, sweep or timer and continues no execution. */
  get isReadOnly(): boolean {
    return this.sources.registers === false;
  }

  /** Throws `ApplicationStoppingError` for an instance that registers no build: it starts, answers and recovers nothing. */
  assertRegistered(): void {
    if (this.isReadOnly) throw new ApplicationStoppingError({ message: UNREGISTERED_BUILD });
  }

  /** The build as registered: `undefined` before `register()` (an instance not started has no rank). */
  get ref(): BuildRef | undefined {
    return this.#ref;
  }

  get snapshot(): ResumeSnapshot {
    return this.sources.snapshot;
  }

  get application(): string {
    return this.sources.application;
  }

  get records(): BuildStore {
    return this.sources.records;
  }

  get log(): FrameworkLog {
    return this.sources.log;
  }

  get clock(): Clock {
    return this.sources.clock;
  }

  /**
   * Saves the snapshot once, takes the rank, and beats: from here the instance is alive under this build. Each workflow's
   * `(version, configHash)` is kept on the build; the result names the workflows whose version another build registered
   * with another hash (a change without a version bump).
   */
  async register(
    workflowConfigs: Readonly<Record<string, BuildWorkflowConfig>>,
  ): Promise<readonly BuildDrift[]> {
    const { sources } = this;
    if (sources.registers === false) return [];
    const registered = await sources.records.registerBuild({
      ...this.#stored(),
      buildId: sources.buildId,
      workflowConfigs,
    });
    this.#ref = {
      buildId: registered.buildId,
      snapshotHash: registered.snapshotHash,
      buildSequence: registered.buildSequence,
    };
    await this.beat(true);
    return registered.drift;
  }

  /** The snapshot as the store keeps it. */
  #stored(): SnapshotRegistration {
    const { application, snapshot, snapshotHash } = this.sources;
    // written as text once: an ingress front asks for it at every root it accepts
    this.#payload ??= JSON.stringify(snapshot);
    const payload = this.#payload;
    return { application, snapshotHash, snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION, payload };
  }

  /** Whether the liveness row was renewed so lately that no sweep can have found this instance gone (half the time to live, for clocks that differ). */
  #isSurelyAlive(): boolean {
    return this.clock.now().getTime() - this.#beatAt < this.deployment.livenessTtl / 2;
  }

  /**
   * Called once a row this build queued is in its queue: the snapshot it names is stored, or is saved again (`ensureSnapshot`: a plain
   * look would still see one that a sweep in progress is about to remove). A sweep keeps the
   * snapshot of a row from then on, but one before it may have found no instance of the build alive: an ingress front has no
   * liveness row, a stalled process does not renew its own. An instance whose row is fresh asks nothing.
   */
  async keepSnapshot(): Promise<void> {
    if (this.#ref !== undefined && !this.#isSurelyAlive())
      await this.records.ensureSnapshot(this.#stored());
  }

  /**
   * Renews the liveness row when it is due (or `force`d); a rollback's new rank arrives with it. After a gap in which a sweep may
   * have found the instance gone, its snapshot is saved again if it was removed: the renewed row keeps it from then on.
   */
  async beat(force = false): Promise<void> {
    const ref = this.#ref;
    if (ref === undefined || this.#isRetired) return;
    // an ingress front has no liveness row (#1614): it registers its build — the roots it queues carry its stamp — and is never alive
    if (!beatsLiveness(this.sources.role)) return;
    const now = this.sources.clock.now().getTime();
    const unavailableProfiles = [...new Set(this.unavailableProfiles())].sort();
    const said = JSON.stringify(unavailableProfiles);
    // a profile that went or came back is told at once: others decide by it whether a variant is run by anybody
    const isDue = now - this.#beatAt >= this.deployment.heartbeatInterval || said !== this.#said;
    if (!force && !isDue) return;
    const rank = await heartbeatBuildRow(this.sources.records, {
      application: this.sources.application,
      instanceId: this.sources.instanceId,
      buildId: ref.buildId,
      snapshotHash: ref.snapshotHash,
      at: now,
      isWorker: this.sources.role === undefined || runsBackground(this.sources.role),
      isCanary: this.sources.isCanary === true,
      unavailableProfiles,
    });
    // after the row, and before the beat counts as made: a restore that fails is tried again at the next beat
    if (!this.#isSurelyAlive()) await this.records.ensureSnapshot(this.#stored());
    this.#beatAt = now;
    this.#said = said;
    this.#rank(rank);
  }

  /** The instance stops: its liveness row goes, so the build is dead at once when no other instance of it is alive. */
  async retire(): Promise<void> {
    if (this.#ref === undefined || this.#isRetired) return;
    this.#isRetired = true;
    // its row is about to go: what it still queues while it stops looks after the snapshot itself
    this.#beatAt = Number.NEGATIVE_INFINITY;
    await this.sources.records.retireInstance(this.sources.application, this.sources.instanceId);
  }

  /** The rank now, re-read from the store at most every `RANK_REFRESH_EVERY` (a rollback takes effect before the next beat); `force` reads it now (an operator's lift). */
  async refreshedRank(force = false): Promise<number> {
    const ref = this.#ref;
    if (ref === undefined) return 0;
    const now = this.sources.clock.now().getTime();
    if (force || now - this.#refreshedAt >= RANK_REFRESH_EVERY) {
      this.#refreshedAt = now;
      const rank = await this.sources.records.buildSequenceOf(
        this.sources.application,
        ref.buildId,
      );
      this.#rank(rank);
    }
    // Stryker disable next-line OptionalChaining: equivalent: `#ref` is set above and never unset
    return this.#ref?.buildSequence ?? ref.buildSequence;
  }

  /** The instant after which a row is not alive. */
  aliveSince(): number {
    return this.sources.clock.now().getTime() - this.deployment.livenessTtl;
  }

  /** This build takes an execution: its start, a resume, a recovery. Refused (`isStamped: false`) for a lower rank; with no registered build, refused with `ApplicationStoppingError` — never skipped. The store checks the token of the `lease` in the same transaction where it has the lease rows (#1614): not held → `ExecutionError.Fenced`. */
  async stamp(
    tenantId: string,
    rootExecutionId: string,
    lease?: StampingLease,
  ): Promise<StampOutcome> {
    const { records, application, unattestedReason, isLeaseProven } = this.sources;
    const target = { records, application, unattestedReason, isLeaseProven };
    return stampOwnBuild(target, this.#ref, tenantId, rootExecutionId, lease);
  }

  /** The snapshot a build saved, read once per hash. */
  async oldSnapshot(snapshotHash: string): Promise<OldSnapshot> {
    const known = this.#olds.get(snapshotHash);
    if (known !== undefined) return known;
    const stored = await this.sources.records.findSnapshot(this.sources.application, snapshotHash);
    if (stored === undefined) return { kind: "missing" };
    const read = readOld(stored.snapshotFormatVersion, stored.payload);
    this.#olds.set(snapshotHash, read);
    return read;
  }

  /** A rank the store gave (none when it does not know the build) takes over only when it is higher. */
  #rank(rank: number | undefined): void {
    const ref = this.#ref;
    if (
      rank === undefined ||
      // Stryker disable next-line ConditionalExpression: equivalent: a rank is only read once the build registered
      ref === undefined
    )
      return;
    this.#ref = { ...ref, buildSequence: Math.max(ref.buildSequence, rank) };
  }
}
