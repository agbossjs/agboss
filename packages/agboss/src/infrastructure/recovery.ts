import { orphanLookOf, type OrphanLook } from "./orphan-pauses.js";
import type { WakeAnswered, WakeParked } from "../app/answered-wake.js";
import type { CloseOrphanTree } from "../app/orphan-tree.js";
import { isHandedOver } from "../app/handed-over.js";
import { problemOf, type RecoverRoot, type RecoveryProblem } from "../app/recover-root.js";
import type { Turn } from "../turns/index.js";
import { seconds, type Milliseconds } from "../units/index.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "./execution-record.repository.js";
import type { FrameworkLog } from "./logger.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import { claimRoomOf, type StepCapacity } from "../app/step-slots.js";
import type { ErasureResume } from "./execution-erasure.js";
import { removeExpired, type RetentionSources } from "./retention-sweep.js";
import { RootWakes, type AnsweredRoot, type StartedRecovery } from "./root-wakes.js";

export { removeExpired, type RetentionSources } from "./retention-sweep.js";

/**
 * Automatic recovery (#265 S30): every application instance looks for the roots left `running` —
 * at its start and then every lease length — and continues each whose lease it can take (its
 * holder died, or stopped and released it) from its last checkpoint. A root this instance is not
 * compatible with is left to another one and logged once. With the in-memory defaults nothing
 * survives a restart, so there is nothing to recover; recovery works with persistent stores.
 * Each look also removes what the stores keep past its retention: the resolved
 * pause records (#267 S107), the mesh requests' answers (#398), the kept executions (#401), the
 * fenced effects' results and marks (#500), the audit log's rows (#501) and the ledger's entries
 * (#771). An instance that caps its steps (#332, `@Application({ maxConcurrentSteps })`) starts at most as
 * many recoveries per look as it has free step slots, none when it is full — the orphans are left to
 * an idle instance; a look cut short by that goes on from where it stopped next time, so every
 * record is reached in turn.
 */

/** How often an instance looks: the lease length, so an expired lease is found within one more. */
export const SWEEP_EVERY: Milliseconds = seconds(30);

/** How many `running` records one look-up reads at a time. */
const PAGE = 50;

/** The recovery sweep of one application instance. */
export interface RecoverySweep {
  /** Stops looking (the first step of a graceful stop); resolves when its recoveries ended. */
  stop(): Promise<void>;
  /**
   * When its last look ended — its start before the first (#300): liveness reads it, a sweep stuck
   * in a store never ends one.
   */
  lastSweptAt(): Date;
  /** Whether `stop()` was called. */
  isStopped(): boolean;
  /** Continues one tree now, whose answer this instance recorded (#1614); nothing on an instance that runs no sweep. */
  wake(root: AnsweredRoot): void;
}

/**
 * What the sweep reads and continues: the records, each workflow's recovery by its name, the clock;
 * and the stores it removes old rows from.
 */
export interface RecoverySources extends RetentionSources {
  readonly records: ExecutionRecordRepository;
  readonly workflows: ReadonlyMap<string, RecoverRoot>;
  /** Each workflow's ending of a tree whose end an instance died in (#939); none = no orphan look. */
  readonly orphans?: ReadonlyMap<string, CloseOrphanTree> | undefined;
  /** Each workflow's wake of a `paused` root beside an untaken answer (#1187), by bundle. */
  readonly wakes?: ReadonlyMap<string, WakeAnswered> | undefined;
  /** Each workflow's wake of a `paused` root an `app.unpause` died on (#1341c), by bundle. */
  readonly parked?: ReadonlyMap<string, WakeParked> | undefined;
  /** Where its problems go: the application's log. */
  readonly log: FrameworkLog;
  /** Stops the recoveries in flight like the app's other executions (the shutdown timeout). */
  readonly signal: AbortSignal;
  /** The instance's step slots (#332); absent = no cap, every recoverable root is taken. */
  readonly capacity?: StepCapacity | undefined;
  /** The application's observers: told of each look that removed or failed to remove rows (`onTtlSweep`). */
  readonly observer?: Pick<ExecutionObserverManager, "onTtlSweep"> | undefined;
  /** The erasures nobody runs (#1471): each look takes and finishes the unfinished ones, as the number it took. */
  readonly erasures?: { readonly resume: ErasureResume } | undefined;
}

/** A recovery this instance started: the tree, and its end. */
interface RecoveryAtWork {
  readonly tenantId: string;
  readonly executionId: string;
  readonly done: Promise<void>;
}

/** One instance's sweep: its look-ups, the recoveries it started, the problems it logged. */
class Sweeper implements RecoverySweep {
  readonly #stopped = new AbortController();
  /** The recoveries at work, by record: one whose tree holds no step slot yet is about to take one. */
  readonly #inFlight = new Map<string, RecoveryAtWork>();
  readonly #logged = new Set<string>();
  readonly #loop: Promise<void>;
  /** The removal of old rows in progress (#1689): beside the looks, never in their way. */
  #retaining: Promise<void> | undefined;
  #lastSweptAt: Date;
  readonly #orphans: OrphanLook | undefined;
  readonly #wakes: RootWakes;
  /** Where a look cut short by the free step slots stopped: the next one goes on after it. */
  #resumeAfter: string | undefined;

  constructor(private readonly sources: RecoverySources) {
    this.#lastSweptAt = sources.clock.now();
    const { parked } = sources;
    const looked = {
      ...sources,
      parked: parked === undefined ? undefined : { wakes: parked, list: sources.records },
    };
    this.#orphans = orphanLookOf(looked, (text) => {
      this.#failed(text);
    });
    this.#wakes = new RootWakes({
      ...{ records: sources.records, clock: sources.clock, wakes: sources.wakes },
      stopped: this.#stopped.signal,
      recover: (record) => this.#recoveryOf(record),
      report: ({ tenantId, rootExecutionId: executionId }, error) => {
        const text = `the answer of execution ${executionId} is recorded, but it could not be continued at once (${String(error)}): the next sweep continues it`;
        this.#log({ code: "recovery.failed", text, isBroken: true, executionId, tenantId });
      },
    });
    this.#loop = this.#run();
  }

  lastSweptAt(): Date {
    return this.#lastSweptAt;
  }

  isStopped(): boolean {
    return this.#stopped.signal.aborted;
  }

  wake(root: AnsweredRoot): void {
    this.#wakes.wake(root);
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    await this.#loop;
    await this.#retaining;
    await this.#wakes.settled();
    await Promise.allSettled([...this.#inFlight.values()].map(({ done }) => done));
  }

  async #run(): Promise<void> {
    while (!this.#stopped.signal.aborted) {
      // the open pauses first: a root it woke (#1187) is `running` for this look's recoveries
      await this.#orphans?.lookSafely(() => this.#stopped.signal.aborted);
      // the parked roots an unpause died on are looked at only while the store answers: marked
      // `running` now, recovered by the next sweep
      if (await this.#sweepSafely())
        await this.#orphans?.lookParkedSafely(() => this.#stopped.signal.aborted);
      await this.#resumeErasures();
      this.#retain();
      this.#lastSweptAt = this.sources.clock.now();
      await this.sources.clock.sleep(SWEEP_EVERY, this.#stopped.signal);
    }
  }

  /** `#sweep`; `false` when a store failed (logged, asked again at the next sweep). */
  async #sweepSafely(): Promise<boolean> {
    try {
      await this.#sweep();
      return true;
    } catch (error) {
      this.#failed(`recovery could not list the running executions: ${String(error)}`);
      return false;
    }
  }

  /** The unfinished erasures taken and finished (#1471); a failure is logged and asked again at the next look. */
  async #resumeErasures(): Promise<void> {
    if (this.sources.erasures === undefined || this.#stopped.signal.aborted) return;
    try {
      await this.sources.erasures.resume((text) => {
        this.#failed(text);
      });
    } catch (error) {
      this.#failed(`recovery could not finish an unfinished erasure: ${String(error)}`);
    }
  }

  /**
   * Starts the removal of the rows past their retention, not awaited (#1689): it may read a folder of files or a bucket, and
   * a crashed execution must not wait for that. One at a time: a look that finds the last one still at work starts none.
   * `stop()` waits for it, as for a look: an application that lives for one look only still removes its old rows.
   */
  #retain(): void {
    this.#retaining ??= this.#removeExpired()
      .catch((error: unknown) => {
        const text = `the rows past their retention could not be removed: ${String(error)}`;
        this.#log({ code: "recovery.failed", text, isBroken: true });
      })
      .finally(() => {
        this.#retaining = undefined;
      });
  }

  /** The rows past their retention removed, and told to the observers (`onTtlSweep`). */
  async #removeExpired(): Promise<void> {
    const { clock, observer } = this.sources;
    const at = clock.now();
    const swept = await removeExpired(this.sources, (text) => {
      this.#failed(text);
    });
    if (observer === undefined || swept.length === 0) return;
    await observer.onTtlSweep({
      at,
      durationMs: clock.now().getTime() - at.getTime(),
      categories: swept.map(({ what, removed, notOurs, failure }) => ({
        category: what,
        removed,
        ...(notOurs === undefined ? {} : { notOurs }),
        ...(failure === undefined ? {} : { error: failure }),
      })),
    });
  }

  /** How many recoveries this look may start: the free step slots (#332), else every one. */
  #recoveriesAllowed(): number {
    const { capacity } = this.sources;
    return capacity === undefined ? Number.POSITIVE_INFINITY : capacity.freeSlots();
  }

  /**
   * Every `running` record, page by page; each one's recovery started, not awaited — at most as
   * many as the free step slots (#332): a look cut short remembers where it stopped.
   */
  async #sweep(): Promise<void> {
    let allowed = this.#recoveriesAllowed();
    if (allowed <= 0) return;
    let after = this.#resumeAfter;
    this.#resumeAfter = undefined;
    for (;;) {
      const page = await this.sources.records.findByStatus({
        status: ExecutionRecordStatus.Running,
        limit: PAGE,
        ...(after === undefined ? {} : { cursor: after }),
      });
      for (const record of page.items) {
        if (this.#stopped.signal.aborted) return;
        if (allowed <= 0) {
          this.#resumeAfter = after;
          return;
        }
        if (this.#recover(record)) allowed -= 1;
        after = record.id;
      }
      if (page.nextCursor === undefined || this.#stopped.signal.aborted) return;
    }
  }

  /** The recovery of a root woken by its answer: the one at work, or one started within the free step slots, less the recoveries that take one next. */
  #recoveryOf(record: Turn): StartedRecovery | undefined {
    const atWork = this.#inFlight.get(record.id);
    if (atWork !== undefined) return { done: atWork.done, isJoined: true };
    if (claimRoomOf(this.sources.capacity, this.#inFlight.values()) <= 0) return undefined;
    this.#recover(record);
    const started = this.#inFlight.get(record.id);
    return started && { done: started.done, isJoined: false };
  }

  /** Starts the record's recovery; `false` when it is not this instance's to start now. */
  #recover(record: Turn): boolean {
    const recoverRoot = this.sources.workflows.get(record.workflow);
    // another application's record on a shared store, or one already being continued here
    if (recoverRoot === undefined || this.#inFlight.has(record.id)) return false;
    const done = recoverRoot(record, this.sources.signal)
      .catch((error: unknown) => {
        if (isHandedOver(error)) return;
        this.#log(problemOf(record, error));
      })
      .finally(() => {
        this.#inFlight.delete(record.id);
      });
    const { tenantId, runId } = record;
    this.#inFlight.set(record.id, { tenantId, executionId: runId ?? record.id, done });
    return true;
  }

  /** A look of the sweep that failed: logged, and tried again at the next one. */
  #failed(text: string): void {
    this.#log({ code: "recovery.failed", text, isBroken: true });
  }

  /** Each problem once per instance (an incompatible root is seen again every sweep). */
  #log(problem: RecoveryProblem): void {
    const { code, text, executionId, tenantId } = problem;
    if (this.#logged.has(text)) return;
    this.#logged.add(text);
    const { log } = this.sources;
    const subject = { executionId, tenantId };
    if (problem.isBroken) log.error(code, text, subject);
    else log.warn(code, text, subject);
  }
}

/** Starts the sweep of one application instance: a look-up now, then every lease length. */
export const startRecoverySweep = (sources: RecoverySources): RecoverySweep => new Sweeper(sources);
