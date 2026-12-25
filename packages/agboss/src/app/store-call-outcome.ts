import type { Class } from "../components/injection.js";
import { StoreError } from "../core/error-families/store-errors.js";
import { waitOf, type Clock } from "../infrastructure/clock.js";
import { tellOfWork } from "../infrastructure/fenced-work-time.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import {
  isStoreOutcomeUnknown,
  isStoreWithoutVerdict,
  StoreOutcomeSource,
  type StoreWithoutVerdict,
} from "../infrastructure/store-call-timeout.js";
import { STORE_CALL_BOUND } from "./lease-fence.js";
import { ExecutionLeaseLostError } from "./lease-lost.js";
import type { FailedStoreCall, StoreOutages } from "./store-outages.js";
import type { StoreCallLimit } from "./store-call-kind.js";

/** What a bounded call reports when it ends in a timeout or a store error (#928). */

/** Where a call given up at its bound is counted (`agboss.instance.store_calls.timed_out`). */
export interface StoreCallCounter {
  add(count: number, attributes: Record<string, string>): void;
}

/** What runs around one call of a store: the store, the call's arguments and the call itself; its result is the call's. */
export type StoreCallGuard = (
  store: object,
  args: readonly unknown[],
  call: () => unknown,
) => unknown;

/** What the bound reports to: the clock it runs on, and the log and counter once the instance has them. */
export interface StoreCallParts {
  readonly clock: Clock;
  readonly log?: FrameworkLog | undefined;
  /** Counts a timeout: `agboss.instance.store_calls.timed_out`. */
  readonly timedOut?: StoreCallCounter | undefined;
  /** Whether a dry run in progress (#1620) answers these stores from its own overlays: the application's own bounds only. */
  readonly routesDryRun?: boolean | undefined;
  /** Where a call that failed is remembered (#1878); absent: nowhere. */
  readonly outages?: Pick<StoreOutages, "saw"> | undefined;
  /** What runs around an operation of a contract's stores (#1689), a dry run's overlays aside; `undefined`: nothing. */
  readonly guardOf?: (contract: Class, operation: string) => StoreCallGuard | undefined;
}

/** The facts of one call a bound reports. */
export interface CallFacts extends StoreCallLimit {
  readonly contract: string;
  /** What the call was made on and with: whose tree it was for (#1878). */
  readonly call: Pick<FailedStoreCall, "contract" | "args">;
  readonly store: string;
  readonly operation: string;
}

/**
 * `value` as an `Error`: itself, or an `Error` with its text and itself as the cause. A value that
 * cannot be turned into text (a `toString` that throws) is still an error, never a throw: the call
 * that rejected with it must settle.
 */
export function errorOf(value: unknown): Error {
  if (value instanceof Error) return value;
  let text: string;
  try {
    text = String(value);
  } catch {
    text = "a value that cannot be read as text";
  }
  return new Error(text, { cause: value });
}

/** Runs a report (a log line, a counter): one that throws never changes how the call ends. */
function quietly(report: () => void): void {
  try {
    report();
  } catch {
    // the report is lost, the call's outcome is not
  }
}

/** Logs and counts a call given up on: `store.call-timeout`, `agboss.instance.store_calls.timed_out`. */
function reportTimeout(
  parts: StoreCallParts,
  facts: CallFacts,
  error: StoreError.CallTimeout,
): void {
  const how =
    error.source === StoreOutcomeSource.Framework
      ? `${facts.kind} call; its late answer is dropped`
      : `${facts.kind} call; the store's own timeout`;
  const { executionId, tenantId } = {
    executionId: facts.lease?.leaseExecutionId,
    tenantId: facts.lease?.tenantId,
  };
  const { source } = error;
  const { contract, operation, kind } = facts;
  quietly(() =>
    // Stryker disable next-line OptionalChaining: equivalent: with no log `parts.log.warn` throws a TypeError, which `quietly` swallows as the missing log does
    parts.log?.warn("store.call-timeout", `${error.message} (${how})`, { executionId, tenantId }),
  );
  // Stryker disable next-line OptionalChaining: equivalent: with no counter `parts.timedOut.add` throws a TypeError, which `quietly` swallows as the missing counter does
  quietly(() => parts.timedOut?.add(1, { contract, operation, source, kind }));
}

/** Errors that an application's own code threw inside a store call (a fenced effect's work): of its database, not of the store. */
const ofUserCode = new WeakSet<Error>();

/**
 * Remembers that a call of the store failed, whoever is told of it (#1878): a renewal's rejection is dropped by its holder. What the
 * application's own code threw inside the call says nothing of the store.
 */
export function remembered(parts: StoreCallParts, facts: CallFacts, error: unknown): void {
  if (error instanceof Error && ofUserCode.has(error)) return;
  quietly(() =>
    // Stryker disable next-line OptionalChaining: equivalent: with no outages tracker `parts.outages.saw` throws a TypeError, which `quietly` swallows as the missing tracker does
    parts.outages?.saw(
      {
        ...facts.call,
        operation: facts.operation,
        leaseExecutionId: facts.lease?.leaseExecutionId,
      },
      error,
    ),
  );
}

/** What the holder is told and the log shows when the bound fired. */
export function timedOut(parts: StoreCallParts, facts: CallFacts): StoreError.CallTimeout {
  const { store, operation } = facts;
  const timeout = facts.bound;
  const error = new StoreError.CallTimeout({
    store,
    operation,
    timeout,
    source: StoreOutcomeSource.Framework,
  });
  // a lease nobody could renew leaves a call less than its bound: that the work took half of the rest says nothing of the work
  tellOfWork(error, facts.call.args[1], waitOf(Math.max(timeout, STORE_CALL_BOUND)));
  reportTimeout(parts, facts, error);
  return error;
}

/** `error`, thrown by the application's own code inside a store call, told from the store's own (#1609). */
export function thrownByUserCode(error: unknown): unknown {
  if (error instanceof Error) ofUserCode.add(error);
  return error;
}

/** Whether the store gave no verdict: its outcome is unknown, or the store itself said that nothing changed. */
const isWithoutVerdict = (error: unknown): error is StoreWithoutVerdict =>
  isStoreWithoutVerdict(error) && (isStoreOutcomeUnknown(error) || !ofUserCode.has(error));

/**
 * What a rejection of the store becomes: a hand-over when the call was leased and the store gave no
 * verdict on it (#1609: a run half done is not failed, and undone, over a lost connection). A store's own command timeout is counted and logged here, as the bound's own is.
 */
export async function failure(
  parts: StoreCallParts,
  facts: CallFacts,
  error: unknown,
): Promise<Error> {
  remembered(parts, facts, error);
  if (error instanceof StoreError.CallTimeout && error.source === StoreOutcomeSource.Command)
    reportTimeout(parts, facts, error);
  const { lease } = facts;
  if (lease === undefined || !isWithoutVerdict(error)) return errorOf(error);
  if (!("source" in error) || error.source !== StoreOutcomeSource.Framework)
    quietly(() =>
      // Stryker disable next-line OptionalChaining: equivalent: with no log `parts.log.warn` throws a TypeError, which `quietly` swallows as the missing log does
      parts.log?.warn(
        isStoreOutcomeUnknown(error) ? "store.outcome-unknown" : error.code,
        `${error.message} (${facts.kind} call: the tree is handed over, the next holder reconciles it)`,
        { executionId: lease.leaseExecutionId, tenantId: lease.tenantId },
      ),
    );
  // an abandon that fails leaves the lease to expire in its store, which is what a hand-over does anyway
  try {
    await lease.abandon?.(error);
  } catch (abandonError) {
    quietly(() =>
      // Stryker disable next-line OptionalChaining: equivalent: with no log `parts.log.warn` throws a TypeError, which `quietly` swallows as the missing log does
      parts.log?.warn(
        "execution.lease-abandon-failed",
        `abandoning the lease failed (${abandonError instanceof Error ? abandonError.message : String(abandonError)}); it expires in its store`,
        { executionId: lease.leaseExecutionId, tenantId: lease.tenantId },
      ),
    );
  }
  return new ExecutionLeaseLostError({ rootExecutionId: lease.leaseExecutionId, cause: error });
}

/** The error of a call whose lease was lost while it hung: the lease's own reason. */
export const lostOf = (facts: CallFacts, reason: unknown): Error =>
  reason instanceof Error
    ? reason
    : new ExecutionLeaseLostError({ rootExecutionId: facts.lease?.leaseExecutionId ?? "" });
