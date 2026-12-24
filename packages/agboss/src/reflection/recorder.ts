import { AsyncLocalStorage } from "node:async_hooks";
import { ErasureInProgressError } from "../core/erasure-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { ReflectionRollupRepository } from "../infrastructure/reflection-rollup.repository.js";
import { feedbackRollupOf, type FeedbackFacts } from "./feedback-delta.js";
import { runRollupOf } from "./run-delta.js";
import type { EndedRunFacts, LateRunFacts, ReflectionSettings } from "./run-facts.js";

/** Where the recorder's warnings go. */
export interface ReflectionLog {
  warn(code: string, text: string, fields: Readonly<Record<string, unknown>>): void;
}

/** The most rollups that wait for the store: a run ends no later for a slow one, and its memory stays bounded. */
export const MAX_PENDING_ROLLUPS = 1_000;

/** Reads what a run's end does not wait for: its thread's owner, the time its pauses took. */
export type LateFactsRead = () => Promise<LateRunFacts>;

/** One rollup that waits for the store. */
interface Pending {
  readonly run: EndedRunFacts;
  readonly late: LateFactsRead | undefined;
  readonly write: (run: EndedRunFacts) => Promise<void>;
  /** The writes to try: a run counts once however often it is written, a feedback counts each time. */
  readonly attempts: number;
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
        { once: true, signal: done },
      );
  });

/**
 * Writes what a run ended with, and what a person said of it, into the rollup store (#1664). It is `$0` — no model call — and it
 * neither fails nor delays what it records: a rollup joins a bounded queue in this process and is written in the background, one
 * at a time. When the queue is full its oldest rollup is dropped and counted; `flush` writes what waits before the instance
 * closes. A refused run (a name no store may key by), a failed write and a drop are warnings that name the execution and never
 * the error's text (a connection string is not a log line).
 */
export class ReflectionRecorder {
  readonly #pending: Pending[] = [];
  /** The work is the instance's: it takes no lease, dry-run or tenant scope of the run that happened to wake it. */
  readonly #outside = AsyncLocalStorage.snapshot();
  #writing: Promise<void> | undefined;
  #dropped = 0;
  #unsaidDrops = 0;

  constructor(
    private readonly store: ReflectionRollupRepository,
    private readonly settings: ReflectionSettings,
    private readonly log: ReflectionLog,
    private readonly maxPending: number = MAX_PENDING_ROLLUPS,
  ) {}

  /** The rollups that were never written because the queue was full or the instance closed first. */
  get droppedRollups(): number {
    return this.#dropped;
  }

  /** A run that ended or rests at a pause; `late` is read in the background. */
  recordEnded(run: EndedRunFacts, late?: LateFactsRead): void {
    this.#add({ run, late, attempts: 2, write: (facts) => this.#writeRun(facts) });
  }

  /** A feedback on a kept run; written once at most, as a repeat would count it twice. */
  recordFeedback(run: EndedRunFacts, feedback: FeedbackFacts, late?: LateFactsRead): void {
    this.#add({ run, late, attempts: 1, write: (facts) => this.#writeFeedback(facts, feedback) });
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
    if (deadline?.aborted !== true) return;
    this.#countDropped(this.#pending.splice(0).length);
    this.#sayDropped();
  }

  #add(pending: Pending): void {
    this.#pending.push(pending);
    if (this.#pending.length > this.maxPending) {
      this.#pending.shift();
      this.#countDropped(1);
    }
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

  async #writeOne({ run, late, write, attempts }: Pending): Promise<void> {
    for (let left = attempts; left > 0; left -= 1) {
      try {
        await write({ ...run, ...(await late?.()) });
        return;
      } catch (error) {
        if (isErasure(error)) return;
        if (left === 1) this.#warn("reflection.failed", run, "could not be written");
      }
    }
  }

  async #writeRun(run: EndedRunFacts): Promise<void> {
    const made = runRollupOf(run, this.settings);
    if ("refused" in made) this.#warn("reflection.refused", run, `was refused: ${made.refused}`);
    else await this.store.recordRunDelta(made.delta, made.anomaly);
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

  #warn(code: string, { executionId, tenantId }: EndedRunFacts, what: string): void {
    this.log.warn(code, `the rollup of execution ${executionId} ${what}`, {
      executionId,
      tenantId,
    });
  }
}
