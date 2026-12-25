import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../infrastructure/execution-lease.repository.js";
import type { LeaseTaking, RenewalCheck } from "./execution-leases.js";
import { renewalOf, type LeaseFence } from "./lease-fence.js";
import { leasedRenewal } from "./lease-scope.js";
import type { HolderWord } from "./holder-word.js";
import type { LeaseTurns } from "./lease-yields.js";

/**
 * Store-side renewal helpers (`renewNow` and background `renew`) shared by `HeldLease`
 * (#335, #928, #1852).
 */

export async function renewLeaseNow(params: {
  readonly lease: Parameters<typeof leasedRenewal>[0];
  readonly taking: LeaseTaking;
  readonly held: ExecutionLease | undefined;
  readonly isYieldedNow: boolean;
  readonly fence: LeaseFence;
  readonly checks: readonly RenewalCheck[];
  readonly word: HolderWord;
}): Promise<void> {
  const { lease, taking, held, isYieldedNow, fence, checks, word } = params;
  // no step runs while the lease is yielded: a confirmation now is not this holder's
  if (held === undefined || isYieldedNow) return fence.lose();
  // unanswered, it hands over (#928): the one renewal that is bounded by the lease's trust
  const { sentAt, renewed } = await word.renewal(() =>
    leasedRenewal(lease, () => renewalOf(taking, held)),
  );
  // anything but a confirmed renewal is a hand-over: the tree goes on where the lease is held
  if (typeof renewed !== "number") fence.lose();
  fence.settle(sentAt, renewed);
  for (const check of checks) await check();
}

export async function renewLeaseInBackground(params: {
  readonly taking: LeaseTaking;
  readonly turns: LeaseTurns;
  readonly current: () => ExecutionLease | undefined;
  readonly fence: LeaseFence;
  readonly checks: readonly RenewalCheck[];
  readonly word: HolderWord;
}): Promise<void> {
  const { taking, turns, current, fence, checks, word } = params;
  const renewal = await word.renewal(() =>
    turns.run(async () => {
      const held = current();
      return held === undefined ? undefined : { held, ...(await renewalOf(taking, held)) };
    }),
  );
  if (renewal === undefined) {
    for (const check of checks) await check();
    return;
  }
  // released meanwhile: the answer is for a lease this holder gave up
  if (renewal.held !== current()) return;
  fence.settle(renewal.sentAt, renewal.renewed);
  if (typeof renewal.renewed === "number") for (const check of checks) await check();
}

export type { ExecutionLeaseRepository };
