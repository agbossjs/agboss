import type { Class } from "../components/injection.js";
import { AGBossError } from "../core/errors.js";
import { StoreError } from "../core/error-families/store-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { isOfSlowWork } from "../infrastructure/fenced-work-time.js";
import { isStoreOutcomeUnknown, StoreOutcomeSource } from "../infrastructure/store-call-timeout.js";
import { EXECUTION_LEASE } from "./lease-fence.js";

/**
 * What this instance saw its stores fail at lately (#1878). A store that cannot be reached ends the leases of healthy holders, and whoever
 * takes their trees over meets the same outage: such a takeover tells nothing of the tree's own step.
 */

/** How long a failure explains a takeover: the lost lease runs out, and the next look, one more lease later at most (`SWEEP_EVERY`), finds it. */
const EXPLAINS_FOR = EXECUTION_LEASE * 2;
/** How many different calls are remembered: an outage fails thousands, and one that names another tree is enough. */
const REMEMBERED = 100;

/** A store call that failed: its contract, its arguments and the execution whose lease it ran under. */
export interface FailedStoreCall {
  readonly contract: Class;
  /** The method of the contract that was called. */
  readonly operation: string;
  readonly args: readonly unknown[];
  readonly leaseExecutionId?: string | undefined;
}

/**
 * The calls that keep, take or give a lease. What else the lease store is asked for ends no holder: a look that fails for good, such as a
 * query one release got wrong, would else keep every step that kills its process from ever being held.
 */
const LEASE_CALLS: ReadonlySet<string> = new Set([
  "acquire",
  "renew",
  "yield",
  "reclaim",
  "release",
  "retire",
]);

/** Whether the lease store itself failed at a lease: a driver's error or a store's, never its refusal (a fence, an erased tree). */
const isLeaseStoreFailure = (
  { contract, operation }: Pick<FailedStoreCall, "contract" | "operation">,
  error: unknown,
): boolean =>
  LEASE_CALLS.has(operation) &&
  (contract === ExecutionLeaseRepository ||
    contract.prototype instanceof ExecutionLeaseRepository) &&
  (error instanceof StoreError || !(error instanceof AGBossError));

/**
 * Whether `error` says that a store could not be reached: not that it answered no (a deadlock, a lock another holds, a failover), nor that
 * a fenced effect's own work used up the time of its call.
 */
export const isUnreached = (error: unknown): boolean =>
  (isStoreOutcomeUnknown(error) && !isOfSlowWork(error)) ||
  (error instanceof StoreError.Unavailable && error.source !== StoreOutcomeSource.Store);

/** The names of an argument's fields that say which execution or thread a call is for; a tenant's id names no tree. */
const NAMES_TREE = /^(?:root|lease)?(?:execution|run|thread|turn)_?id$/iu;
/** No id is longer: a longer text is a payload. */
const LONGEST_ID = 200;
/** How deep they are looked for: `{ configurable: { thread_id } }`. */
const DEEP = 2;

function namesIn(value: unknown, depth: number): readonly string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, field]: [string, unknown]) => {
    if (typeof field === "string") return NAMES_TREE.test(key) ? [field] : [];
    return depth > 1 ? namesIn(field, depth - 1) : [];
  });
}

/** Every id a call names: its arguments that are text, the ids in those that are records, and its lease's execution. */
const namesOf = ({ args, leaseExecutionId }: FailedStoreCall): ReadonlySet<string> =>
  new Set([
    ...args.flatMap((arg) => {
      if (typeof arg !== "string") return namesIn(arg, DEEP);
      return arg.length <= LONGEST_ID ? [arg] : [];
    }),
    ...(leaseExecutionId === undefined ? [] : [leaseExecutionId]),
  ]);

/** Whether a call was for `id`, or for a child on a thread below it (`<id>/child/…`). */
const isNamed = (names: ReadonlySet<string>, id: string): boolean =>
  names.has(id) || [...names].some((name) => name.startsWith(`${id}/`));

export class StoreOutages {
  /** The calls that failed, by the ids they name, the latest last; when each failed last. */
  readonly #failed = new Map<
    string,
    { readonly names: ReadonlySet<string>; readonly at: number }
  >();

  constructor(private readonly clock: Pick<Clock, "monotonicNow">) {}

  /** `call` ended with `error`: remembered when it says that a store could not be reached. */
  saw(call: FailedStoreCall, error: unknown): void {
    if (!isUnreached(error) && !isLeaseStoreFailure(call, error)) return;
    const names = namesOf(call);
    const key = JSON.stringify([...names]);
    this.#failed.delete(key);
    this.#failed.set(key, { names, at: this.clock.monotonicNow() });
    if (this.#failed.size > REMEMBERED) {
      for (const oldest of this.#failed.keys()) {
        this.#failed.delete(oldest);
        break;
      }
    }
  }

  /**
   * Whether an outage explains that the tree with `ids` was taken over: a call that was not made for it failed within a lease and a sweep.
   * A call of its own explains nothing — a step that makes its own store calls fail would never be held.
   */
  explains(ids: readonly string[]): boolean {
    const since = this.clock.monotonicNow() - EXPLAINS_FOR;
    return [...this.#failed.values()].some(
      ({ names, at }) => at >= since && !ids.some((id) => isNamed(names, id)),
    );
  }
}
