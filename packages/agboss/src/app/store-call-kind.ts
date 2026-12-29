import type { Class } from "../components/injection.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { waitOf } from "../infrastructure/clock.js";
import { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { FrameLease } from "../flow/context/frame.js";
import type { Milliseconds } from "../units/index.js";
import { LONG_CALL_BOUND, RENEW_BOUND, STORE_CALL_BOUND } from "./lease-fence.js";
import { callScopeOf } from "./lease-scope.js";

/**
 * How long a store call may take, and what happens at its bound (#928): decided when the call
 * starts, from the lease scope it runs in and from what it is.
 */

/** What the bound does when it fires. */
export enum StoreCallKind {
  /** Under a held lease: the holder hands the tree over (`abandon`). */
  Leased = "leased",
  /** Anywhere else: an ordinary store error. */
  Unleased = "unleased",
  /** A retention delete or an A2A file body: an ordinary store error after minutes, never a hand-over. */
  Long = "long",
}

/** The contract methods that prune a backlog: `deleteExpired`, `deleteIdleThreads`, `compactPayloadsBefore`, the older `delete…Before`, and the build store's `sweepSnapshots` and `forgetExecutionBuilds`. */
export const MAINTENANCE_METHODS =
  /^(?:delete\w*Before|compact\w*Before|deleteExpired|deleteIdleThreads|sweepSnapshots|forgetExecutionBuilds)$/u;

/** The contracts whose every call is long: a file body is not a fencing event. */
export const LONG_CONTRACTS: ReadonlySet<Class> = new Set<Class>([FileRepository]);

/** What a call is bounded by, and the lease it hands over when it is leased. */
export interface StoreCallLimit {
  readonly kind: StoreCallKind;
  readonly bound: Milliseconds;
  /** The lease of a `Leased` call; `undefined` otherwise. */
  readonly lease: FrameLease | undefined;
}

/** The lease of a leased call when it is held, trusted and its parts are there (a unit runner has none). */
function trustedLease(lease: FrameLease | undefined, method: string): FrameLease | undefined {
  if (lease?.left === undefined || lease.signal === undefined || lease.abandon === undefined)
    return undefined;
  // a reclaim runs while the lease is yielded: its own token is what it asks for
  const isHeld =
    !lease.signal.aborted && lease.left > 0 && (method === "reclaim" || !lease.isYielded);
  return isHeld ? lease : undefined;
}

/** Whether `contract` is `base` or extends it: a subclass registered as a contract is that contract everywhere. */
const isContractOf = (contract: Class, base: Class): boolean =>
  contract === base || contract.prototype instanceof base;

/** Whether a call of `contract` can be leased at all: the lease store only reclaims and renews on request. */
function canBeLeased(contract: Class, method: string, isRenewal: boolean): boolean {
  if (!isContractOf(contract, ExecutionLeaseRepository)) return true;
  return method === "reclaim" || (method === "renew" && isRenewal);
}

/** The limit of the call of `method` on a store of `contract` that starts now. */
export function limitOf(contract: Class, method: string): StoreCallLimit {
  const isLong =
    [...LONG_CONTRACTS].some((long) => isContractOf(contract, long)) ||
    MAINTENANCE_METHODS.test(method);
  if (isLong) return { kind: StoreCallKind.Long, bound: LONG_CALL_BOUND, lease: undefined };
  const scope = callScopeOf();
  const lease = canBeLeased(contract, method, scope.isRenewal)
    ? trustedLease(scope.lease, method)
    : undefined;
  if (lease?.left === undefined) {
    // `scope.isRenewal` without a lease: the read a renewal waits for (`confirmingRead`)
    const isRenewal =
      isContractOf(contract, ExecutionLeaseRepository) && (method === "renew" || scope.isRenewal);
    const bound = isRenewal ? RENEW_BOUND : STORE_CALL_BOUND;
    return { kind: StoreCallKind.Unleased, bound, lease: undefined };
  }
  // fixed at the call's start: a renewal meanwhile does not extend it
  return { kind: StoreCallKind.Leased, bound: waitOf(lease.left), lease };
}
