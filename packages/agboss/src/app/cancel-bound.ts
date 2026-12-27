import { ExecutionError } from "../core/error-families/run-errors.js";
import { errorRecordOf } from "../core/error-record.js";
import { COMPENSATION_TIMEOUT } from "../flow/compensation.js";
import type { AppDeps } from "./app-deps.js";
import { keepingAlive, type Clock } from "../infrastructure/clock.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { ms } from "../units/index.js";
import { isHeldForCalls } from "./held-undo.js";
import type { LiveRuns } from "./live-runs.js";

/** What a cancel's bound reads of its workflow's app. */
export interface CancelBoundParts {
  readonly deps: Pick<AppDeps, "compensation">;
  readonly clock: Clock;
  readonly live: Pick<LiveRuns, "moving">;
}

/** An end as `CancelBound` takes it: a failed undo thrown, so that the log tells it when nobody waits any more. */
export async function failedUndoThrown<T>(ending: Promise<T>): Promise<T> {
  const ended = await ending;
  if (ended instanceof ExecutionError.CompensationFailed) throw ended;
  return ended;
}

/**
 * How long one `app.cancel` waits for the ends it carries out itself (#1850): `compensationTimeout` for all of them together.
 * A tree whose child still pays on another instance ends when that child does, however long it takes; its caller is not kept
 * for that. The end goes on under the tree's lease, in flight for the instance's stop, and the caller is told so
 * (`CancelOutput.isUndoPending`). An instance lost meanwhile leaves the tree marked: the recovery sweep of another ends it.
 */
export class CancelBound {
  readonly #since: number;
  #isPending = false;

  constructor(private readonly parts: CancelBoundParts) {
    this.#since = parts.clock.now().getTime();
  }

  /** Whether a tree the cancel reached had not ended when it was left. */
  get isPending(): boolean {
    return this.#isPending;
  }

  /** A tree is left to whoever moves it. */
  leave(): void {
    this.#isPending = true;
  }

  /**
   * What `end` gives when it is done in time, else `late`, with `end` going on by itself; a failure in time rejects. A tree
   * held for calls of unknown outcome (#1843) is `late` too: it ends once they are settled.
   */
  async within<T>(tree: ExecutionTree, end: () => Promise<T>, late: T): Promise<T> {
    const { clock, live } = this.parts;
    const waited = new AbortController();
    const ending = live.moving(keepingAlive(end));
    const left = this.#left();
    const isOver =
      left === 0
        ? Promise.resolve(
            // Stryker disable next-line BooleanLiteral: equivalent: `typeof first === "object"` below is false for both `true` and `false`
            true,
          )
        : clock.sleep(ms(left), waited.signal).then(() => true);
    try {
      const first = await Promise.race([ending.then((value) => ({ value })), isOver]);
      if (first !== true && typeof first === "object") return first.value;
    } catch (error) {
      if (!isHeldForCalls(error)) throw error;
      this.leave();
      return late;
    } finally {
      waited.abort();
    }
    this.leave();
    ending.catch((error: unknown) => {
      this.#toldLate(tree, error);
    });
    return late;
  }

  /** What is left of the bound, in milliseconds. */
  #left(): number {
    const { clock, deps } = this.parts;
    const timeout = deps.compensation?.timeout ?? COMPENSATION_TIMEOUT;
    return Math.max(0, timeout - (clock.now().getTime() - this.#since));
  }

  /** The caller has its answer and hears of no failure any more: the log does, beside the tree's record or its hold. */
  #toldLate({ tenantId, rootExecutionId }: ExecutionTree, error: unknown): void {
    this.parts.deps.compensation?.log?.warn(
      "compensation.failed-after-cancel",
      `the end of execution ${rootExecutionId} failed (${errorRecordOf(error).code}) after app.cancel had answered that its undo was pending: look at its history record and the held executions`,
      { executionId: rootExecutionId, tenantId },
    );
  }
}
