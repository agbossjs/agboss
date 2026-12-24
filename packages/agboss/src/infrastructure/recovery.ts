import { orphanLookOf, type OrphanLook, type OrphanSources } from "./orphan-pauses.js";
import type { WakeAnswered, WakeParked } from "../app/answered-wake.js";
import type { CloseOrphanTree } from "../app/orphan-tree.js";
import type { RecoverRoot } from "../app/recover-root.js";
import { seconds, type Milliseconds } from "../units/index.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "./execution-record.repository.js";
import type { FrameworkLog } from "./logger.js";
import { ProblemLog, type FailedRemoval } from "./problem-log.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { StepCapacity } from "../app/step-slots.js";
import { ErasureLooks, type ErasureResume } from "./erasure-look.js";
import { removeAndTellExpired, type RetentionSources } from "./retention-sweep.js";
import { RecoveriesAtWork } from "./recoveries-at-work.js";
import { RootWakes, type AnsweredRoot } from "./root-wakes.js";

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

/** How many answered trees an instance tries for at once unless it is told (#1614): as many as a workflow's branches run at once. */
export const MAX_ANSWER_TAKES = 10;

/** How long the first look waits for the store's watch of answers to open, at most. */
const WATCH_WAIT: Milliseconds = seconds(5);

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
  /** Continues one tree the store told every worker of (#1614), a random moment later. */
  hear(root: AnsweredRoot): void;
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
  /** The queued children, for the ended trees with no open pause (#1892); absent = no such look. */
  readonly children?: OrphanSources["children"];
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
  /** How many answered trees it tries for at once (#1614); default `MAX_ANSWER_TAKES`. */
  readonly maxAnswerTakes?: number | undefined;
  /** What an answered tree's random moment and turn are drawn with, from 0 to below 1; default `Math.random`. */
  readonly random?: (() => number) | undefined;
  /** Resolves once the store's watch of answers opened or failed (#1614): the first look follows it; absent = no watch. */
  readonly watchTried?: Promise<void> | undefined;
  /**
   * The erasures nobody runs (#1471): each look takes and finishes the unfinished ones. It waits for them for
   * `lookTimeout` at most (#1400): what takes longer goes on beside the looks, so no crashed run waits for it.
   */
  readonly erasures?:
    { readonly resume: ErasureResume; readonly lookTimeout: Milliseconds } | undefined;
}

/** One instance's sweep: its look-ups, the recoveries it started, the problems it logged. */
class Sweeper implements RecoverySweep {
  readonly #stopped = new AbortController();
  readonly #recoveries: RecoveriesAtWork;
  readonly #problems: ProblemLog;
  readonly #loop: Promise<void>;
  /** The removal of old rows in progress (#1689): beside the looks, never in their way. */
  #retaining: Promise<void> | undefined;
  #lastSweptAt: Date;
  readonly #erasures: ErasureLooks | undefined;
  readonly #orphans: OrphanLook | undefined;
  readonly #wakes: RootWakes;
  /** Where a look cut short by the free step slots stopped: the next one goes on after it. */
  #resumeAfter: string | undefined;

  constructor(private readonly sources: RecoverySources) {
    this.#lastSweptAt = sources.clock.now();
    this.#problems = new ProblemLog(sources.log);
    const { parked } = sources;
    const looked = {
      ...sources,
      parked: parked === undefined ? undefined : { wakes: parked, list: sources.records },
    };
    this.#orphans = orphanLookOf(looked, (text, isIncompatible = false) => {
      if (isIncompatible)
        this.#problems.tell({ code: "recovery.incompatible", text, isBroken: false });
      else this.#failed(text);
    });
    this.#recoveries = new RecoveriesAtWork({
      ...{ workflows: sources.workflows, signal: sources.signal, capacity: sources.capacity },
      log: (problem) => {
        this.#problems.tell(problem);
      },
      onEnded: () => {
        this.#wakes.look();
      },
    });
    this.#wakes = new RootWakes({
      ...{ records: sources.records, clock: sources.clock, wakes: sources.wakes },
      random: sources.random,
      stopped: this.#stopped.signal,
      room: () => this.#recoveries.room(),
      atOnce: sources.maxAnswerTakes ?? MAX_ANSWER_TAKES,
      recover: (record) => this.#recoveries.joined(record),
      report: ({ tenantId, rootExecutionId: executionId }, error) => {
        const text = `the answer of execution ${executionId} is recorded, but it could not be continued at once (${String(error)}): the next sweep continues it`;
        const ids = { executionId, tenantId };
        this.#problems.tell({ code: "recovery.failed", text, isBroken: true, ...ids });
      },
    });
    const { erasures, clock } = sources;
    this.#erasures =
      erasures &&
      new ErasureLooks({
        ...{ erasures, clock },
        failed: (text, about) => {
          this.#failed(text, { about });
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

  hear(root: AnsweredRoot): void {
    this.#wakes.hear(root);
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    await this.#loop;
    await this.#erasures?.settled();
    await this.#retaining;
    await this.#wakes.settled();
    await this.#recoveries.settled();
  }

  async #run(): Promise<void> {
    await this.#watchTried();
    while (!this.#stopped.signal.aborted) {
      // the open pauses first: a root it woke (#1187) is `running` for this look's recoveries
      await this.#orphans?.lookAllSafely(() => this.#stopped.signal.aborted);
      // the parked roots an unpause died on are looked at only while the store answers: marked
      // `running` now, recovered by the next sweep
      if (await this.#sweepSafely())
        await this.#orphans?.lookParkedSafely(() => this.#stopped.signal.aborted);
      await this.#erasures?.look(this.#stopped.signal);
      this.#retain();
      this.#lastSweptAt = this.sources.clock.now();
      await this.sources.clock.sleep(SWEEP_EVERY, this.#stopped.signal);
    }
  }

  /** The store's watch of answers opens before the first look (#1614): what is answered between the two is told. */
  async #watchTried(): Promise<void> {
    const { watchTried, clock } = this.sources;
    if (watchTried === undefined) return;
    const over = new AbortController();
    const signal = AbortSignal.any([over.signal, this.#stopped.signal]);
    await Promise.race([watchTried, clock.sleep(WATCH_WAIT, signal)]);
    over.abort();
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

  /**
   * Starts the removal of the rows past their retention, not awaited (#1689): it may read a folder of files or a bucket, and
   * a crashed execution must not wait for that. One at a time: a look that finds the last one still at work starts none.
   * `stop()` waits for it, as for a look: an application that lives for one look only still removes its old rows.
   */
  #retain(): void {
    this.#retaining ??= this.#removeExpired()
      .catch((error: unknown) => {
        this.#failed(`the rows past their retention could not be removed: ${String(error)}`);
      })
      .finally(() => {
        this.#retaining = undefined;
      });
  }

  /** The rows past their retention removed, and told to the observers (`onTtlSweep`). */
  #removeExpired(): Promise<void> {
    return removeAndTellExpired(this.sources, (text, failed) => {
      this.#failed(text, failed);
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
        if (this.#recoveries.start(record)) allowed -= 1;
        after = record.id;
      }
      if (page.nextCursor === undefined || this.#stopped.signal.aborted) return;
    }
  }

  /** A look of the sweep that failed: logged, and tried again at the next one. */
  #failed(text: string, failed: Partial<FailedRemoval> = {}): void {
    const { about, isKnown } = failed;
    this.#problems.tell({ code: "recovery.failed", text, about, isBroken: true }, isKnown);
  }
}

/** Starts the sweep of one application instance: a look-up now, then every lease length. */
export const startRecoverySweep = (sources: RecoverySources): RecoverySweep => new Sweeper(sources);
