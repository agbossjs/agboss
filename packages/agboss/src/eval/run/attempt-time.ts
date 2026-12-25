import type { ExecutionEndEvent, ExecutionErrorEvent } from "../../core/observability.js";
import type {
  ExecutionCancelEvent,
  ExecutionPauseEvent,
  ExecutionStopEvent,
} from "../../core/observability.js";
import type { ExecutionObserver } from "../../core/observer-hooks.js";
import type { ExecutionOutput } from "../../app/types.js";
import type { CostReport } from "../../finops/usage.js";
import type { ComponentRecord } from "../../flow/runtime/records.js";
import { VirtualClock } from "../../testing/clock.js";

/**
 * The business time of one attempt (#886): a virtual clock a case's `passTime` steps move, and what
 * the attempt's executions did on their own meanwhile — a deadline that passed ends or moves a run
 * nobody called, so its outcome is read off the execution observer, not from a return value.
 */

/** How a root execution of the attempt last ended or rested, as its observer heard it. */
export type Ending =
  | {
      readonly kind: "finished";
      readonly finish: ComponentRecord;
      readonly output: unknown;
      readonly spend: CostReport;
    }
  | { readonly kind: "failed"; readonly error: Error }
  | { readonly kind: "cancelled"; readonly reason: string | undefined; readonly spend: CostReport }
  | { readonly kind: "stopped"; readonly reason: string | undefined; readonly spend: CostReport }
  | { readonly kind: "paused" };

/** An ending with its place in the order the attempt heard them. */
export interface HeardEnding {
  readonly seq: number;
  readonly ending: Ending;
}

/** Hears the root executions of one attempt: the last ending of each, numbered. */
export class EndingRecorder implements ExecutionObserver {
  readonly #last = new Map<string, HeardEnding>();
  readonly #passes = new Map<string, { readonly seq: number; readonly output: ExecutionOutput }>();
  #seq = 0;

  /** How many endings were heard so far. */
  get heard(): number {
    return this.#seq;
  }

  /** The last ending of a root execution; `undefined` when none was heard after `after`. */
  since(executionId: string, after: number): Ending | undefined {
    const found = this.#last.get(executionId);
    return found !== undefined && found.seq > after ? found.ending : undefined;
  }

  /** Hears the output of a pass (`InstanceSeams.onPassEnded`), just before its end is observed. */
  readonly passed = (output: ExecutionOutput): void => {
    this.#passes.set(output.executionId, { seq: this.#seq + 1, output });
  };

  /** What the last pass of a root execution gave; `undefined` when none ended after `after`. */
  passSince(executionId: string, after: number): ExecutionOutput | undefined {
    const found = this.#passes.get(executionId);
    return found !== undefined && found.seq > after ? found.output : undefined;
  }

  #record(
    event: { readonly executionId: string; readonly rootExecutionId: string },
    ending: Ending,
  ): void {
    if (event.executionId !== event.rootExecutionId) return;
    this.#seq += 1;
    this.#last.set(event.executionId, { seq: this.#seq, ending });
  }

  onExecutionEnd(event: ExecutionEndEvent): void {
    this.#record(event, {
      kind: "finished",
      finish: event.finish,
      output: event.output,
      spend: event.spend,
    });
  }

  onExecutionError(event: ExecutionErrorEvent): void {
    this.#record(event, { kind: "failed", error: event.error });
  }

  onExecutionCancel(event: ExecutionCancelEvent): void {
    this.#record(event, { kind: "cancelled", reason: event.reason, spend: event.spend });
  }

  onExecutionStop(event: ExecutionStopEvent): void {
    this.#record(event, { kind: "stopped", reason: event.reason, spend: event.spend });
  }

  onExecutionPause(event: ExecutionPauseEvent): void {
    this.#record(event, { kind: "paused" });
  }
}

/** What an attempt's `passTime` moves and hears. */
export interface AttemptTime {
  readonly clock: VirtualClock;
  readonly endings: EndingRecorder;
}

/** A virtual business clock at `now` and the recorder of the attempt's endings. */
export const attemptTimeOf = (now: Date | undefined): AttemptTime => ({
  clock: new VirtualClock(now),
  endings: new EndingRecorder(),
});
