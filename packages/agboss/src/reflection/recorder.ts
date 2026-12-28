import { AsyncLocalStorage } from "node:async_hooks";
import { ErasureInProgressError } from "../core/erasure-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { ReflectionRollupRepository } from "../infrastructure/reflection-rollup.repository.js";
import type { RunSlice } from "./bucket-key.js";
import { feedbackRollupOf, type FeedbackFacts } from "./feedback-delta.js";
import { pauseDeltasOf, type PauseMoments } from "./pause-events.js";
import { runRollupOf } from "./run-delta.js";
import type {
  EndedRunFacts,
  LateRunFacts,
  ReflectionSettings,
  VariantSlice,
  VariantSliceRead,
} from "./run-facts.js";

/** Where the recorder's warnings go. */
export interface ReflectionLog {
  warn(code: string, text: string, fields: Readonly<Record<string, unknown>>): void;
}

/** The most rollups that wait for the store: a run ends no later for a slow one, and its memory stays bounded. */
export const MAX_PENDING_ROLLUPS = 1_000;

/** Reads what a run's end does not wait for: its thread's owner, the time its pauses took. */
export type LateFactsRead = () => Promise<LateRunFacts>;

/** The execution a rollup is of, as a warning names it; a shadow names its experiment itself (#1665). */
type ReflectedExecution = Pick<EndedRunFacts, "tenantId" | "executionId" | "experimentId">;

/** One rollup that waits for the store. */
interface Pending {
  readonly of: ReflectedExecution;
  /** The arm of an experiment the execution counts for, being read since the rollup was added. */
  readonly slice?: Promise<VariantSlice> | undefined;
  readonly write: (slice: VariantSlice) => Promise<void>;
  /** The writes to try: a run and a pause count once however often they are written, a feedback counts each time. */
  readonly attempts: number;
  /** A tree that is being collected (#1689) refuses it as an erased one does; a feedback then waits for the next rollup, once. */
  readonly whenErased?: "wait" | "warn";
}

/** Whether the store refused the write because the run's data is, or is being, erased: nothing is wrong, and nothing is kept. */
const isErasure = (error: unknown): boolean =>
  error instanceof ExecutionError.Erased || error instanceof ErasureInProgressError;

/** Resolves when `signal` aborts. */
const abortOf = (signal: AbortSignal, done: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        // Stryker disable next-line BooleanLiteral: an AbortSignal fires abort at most once, so once: true and once: false behave identically
        { once: true, signal: done },
      );
  });

/**
 * Writes what a run ended with, what became of its pauses and what a person said of it into the rollup store (#1664). It is `$0` — no model call — and it
 * neither fails nor delays what it records: a rollup joins a bounded queue in this process and is written in the background, one
 * at a time. When the queue is full its oldest rollup is dropped and counted; `flush` writes what waits before the instance
 * closes. A refused run (a name no store may key by), a failed write and a drop are warnings that name the execution and never
 * the error's text (a connection string is not a log line).
 */
export class ReflectionRecorder {
  readonly #pending: Pending[] = [];
  /** The feedbacks refused once: every rollup that comes takes them along, so they are never more than the queue holds. */
  readonly #refused: Pending[] = [];
  /** The work is the instance's: it takes no lease, dry-run or tenant scope of the run that happened to wake it. */
  readonly #outside = AsyncLocalStorage.snapshot();
  #writing: Promise<void> | undefined;
  #dropped = 0;
  #unsaidDrops = 0;

  constructor(
    private readonly store: ReflectionRollupRepository,
    readonly settings: ReflectionSettings,
    private readonly log: ReflectionLog,
    private readonly maxPending: number = MAX_PENDING_ROLLUPS,
    /** The experiment and variant the execution was sent to (#1665); none for an application on its own. */
    private readonly variantOf?: VariantSliceRead,
  ) {}

  /** The rollups that were never written because the queue was full or the instance closed first. */
  get droppedRollups(): number {
    return this.#dropped;
  }

  /** A run that ended or rests at a pause; `late` is read in the background. */
  recordEnded(run: EndedRunFacts, late?: LateFactsRead): void {
    this.#add({
      of: run,
      attempts: 2,
      write: async (slice) => {
        await this.#writeRun({ ...run, ...slice, ...(await late?.()) });
      },
    });
  }

  /** A feedback on a kept run; written once at most, as a repeat would count it twice. */
  recordFeedback(run: EndedRunFacts, feedback: FeedbackFacts, late?: LateFactsRead): void {
    this.#add({
      of: run,
      attempts: 1,
      whenErased: "wait",
      write: async (slice) => {
        await this.#writeFeedback({ ...run, ...slice, ...(await late?.()) }, feedback);
      },
    });
  }

  /** What is known of a pause at `now`; `sliceOf` reads in the background what its run is keyed by. */
  recordPause(pause: PauseMoments, now: Date, sliceOf: () => Promise<RunSlice>): void {
    const of = { tenantId: pause.tenantId, executionId: pause.rootExecutionId };
    this.#add({
      of,
      attempts: 2,
      write: async (slice) => {
        await this.#writePause(of, pause, { ...(await sliceOf()), ...slice }, now);
      },
    });
  }

  /** Until everything that waits is written, or `signal` aborts: what still waits then goes on waiting. */
  async written(signal?: AbortSignal): Promise<void> {
    if (this.#writing === undefined) return;
    if (signal === undefined) return this.#writing;
    const done = new AbortController();
    await Promise.race([this.#writing, abortOf(signal, done.signal)]);
    done.abort();
  }

  /** Until everything that waits is written, or `deadline` aborts: what still waits then is dropped and counted. */
  async flush(deadline?: AbortSignal): Promise<void> {
    await this.written(deadline);
    if (this.#refused.length > 0) {
      this.#add();
      await this.written(deadline);
    }
    if (deadline?.aborted !== true) return;
    this.#countDropped(this.#pending.splice(0).length);
    this.#sayDropped();
  }

  /** What the execution counts for, asked at once: the tree forgets it soon after its end. The read's failure waits for whoever takes it. */
  #sliceNow(of: ReflectedExecution): Promise<VariantSlice> | undefined {
    const { variantOf } = this;
    if (variantOf === undefined || of.experimentId !== undefined) return undefined;
    const read = this.#outside(() => variantOf(of));
    read.catch(() => undefined);
    return read;
  }

  #add(...added: readonly Pending[]): void {
    const pending = added.map((one) => ({ ...one, slice: this.#sliceNow(one.of) }));
    this.#pending.push(...this.#refused.splice(0), ...pending);
    const surplus = Math.max(0, this.#pending.length - this.maxPending);
    this.#countDropped(this.#pending.splice(0, surplus).length);
    this.#writing ??= this.#outside(() => this.#writeAll());
  }

  async #writeAll(): Promise<void> {
    // the caller goes on first, whatever the store does in its first synchronous step
    await Promise.resolve();
    for (let next = this.#pending.shift(); next !== undefined; next = this.#pending.shift())
      await this.#writeOne(next);
    this.#writing = undefined;
    this.#sayDropped();
  }

  async #writeOne(pending: Pending): Promise<void> {
    const { of, write, attempts } = pending;
    let read = pending.slice;
    for (let left = attempts; left > 0; left -= 1) {
      try {
        // a run whose variant cannot be read is not written as one of none: the monitor misses it, and says so
        await write((await read) ?? {});
        return;
      } catch (error) {
        if (isErasure(error)) {
          this.#refusedAsErased(pending, error);
          return;
        }
        if (left === 1) this.#warn("reflection.failed", of, "could not be written");
        else read = this.#sliceNow(of);
      }
    }
  }

  /** Nothing was written. A feedback is told nowhere else, so it is tried again when the collection may have been called off. */
  #refusedAsErased(pending: Pending, error: unknown): void {
    if (!(error instanceof ExecutionError.Erased) || pending.whenErased === undefined) return;
    if (pending.whenErased === "wait")
      this.#refused.push({
        ...pending,
        whenErased:
          // Stryker disable next-line StringLiteral: line 196-197 only distinguishes undefined and "wait"
          "warn",
      });
    else this.#warn("reflection.failed", pending.of, "was dropped: its run's data is gone");
  }

  async #writeRun(run: EndedRunFacts): Promise<void> {
    const made = runRollupOf(run, this.settings);
    if ("refused" in made) this.#warn("reflection.refused", run, `was refused: ${made.refused}`);
    else await this.store.recordRunDelta(made.delta, made.anomaly);
    for (const pause of run.pauseMoments ?? [])
      await this.#writePause(run, pause, run, run.endedAt);
  }

  async #writePause(
    of: ReflectedExecution,
    pause: PauseMoments,
    slice: RunSlice,
    now: Date,
  ): Promise<void> {
    const made = pauseDeltasOf(pause, slice, this.settings, now);
    if ("refused" in made) this.#warn("reflection.refused", of, `was refused: ${made.refused}`);
    else for (const delta of made.deltas) await this.store.recordRunDelta(delta);
  }

  async #writeFeedback(run: EndedRunFacts, feedback: FeedbackFacts): Promise<void> {
    const made = feedbackRollupOf(run, feedback, this.settings);
    if ("refused" in made) this.#warn("reflection.refused", run, `was refused: ${made.refused}`);
    else await this.store.recordFeedbackDelta(made.delta, made.anomaly);
  }

  #countDropped(count: number): void {
    this.#dropped += count;
    this.#unsaidDrops += count;
  }

  /** One line for all that were dropped since the last one: an outage writes no line per run. */
  #sayDropped(): void {
    if (this.#unsaidDrops === 0) return;
    const dropped = this.#unsaidDrops;
    this.#unsaidDrops = 0;
    const text = `${String(dropped)} reflection rollups were dropped: the store did not take them in time`;
    this.log.warn("reflection.dropped", text, { dropped });
  }

  #warn(code: string, { executionId, tenantId }: ReflectedExecution, what: string): void {
    this.log.warn(code, `the rollup of execution ${executionId} ${what}`, {
      executionId,
      tenantId,
    });
  }
}
