import type { Clock } from "../infrastructure/clock.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../infrastructure/execution-lease.repository.js";
import type { LeaseTake, LeaseTaking } from "./execution-leases.js";
import { reportTake, reclaimedOf } from "./take-report.js";
import { reclaimOf, sentAtOf } from "./lease-fence.js";
import { leaseTakenWhileYieldedError, type ExecutionLeaseLostError } from "./lease-lost.js";
import { leaseScope } from "./lease-scope.js";
import type { LeaseTurns } from "./lease-yields.js";
import type { WaitingMark } from "./waiting-mark.js";

/**
 * Store-side yield and reclaim transitions shared by `HeldLease` (#516, #1852).
 */

export async function yieldLeaseInStore(params: {
  readonly repository: ExecutionLeaseRepository;
  readonly held: ExecutionLease;
  readonly waiting: WaitingMark;
  readonly isYieldedNow: boolean;
  readonly markYielded: () => void;
  readonly forgetHolder: () => void;
  readonly onLost: () => void;
}): Promise<void> {
  if (params.isYieldedNow) return;
  params.markYielded();
  params.forgetHolder();
  const { repository, held, waiting, onLost } = params;
  // the time left is unused (a yield extends nothing); null: the store did not answer
  if ((await repository.yield(held).catch(() => null)) === undefined) onLost();
  waiting.set(true, held.token);
}

export async function reclaimLeaseInStore(params: {
  readonly lease: Parameters<typeof leaseScope>[0];
  readonly repository: ExecutionLeaseRepository;
  readonly taking: LeaseTaking;
  readonly clock: Clock;
  readonly turns: LeaseTurns;
  readonly held: ExecutionLease;
  readonly isYieldedNow: boolean;
  readonly leaseExecutionId: string;
  readonly take: LeaseTake | undefined;
  readonly setCurrent: (next: ExecutionLease | undefined) => void;
  readonly onLost: (error: ExecutionLeaseLostError) => void;
  readonly onApplied: (next: ExecutionLease, sentAt: ReturnType<typeof sentAtOf>) => void;
}): Promise<void> {
  if (!params.isYieldedNow) return;
  const sentAt = sentAtOf(params.clock);
  const next = await params.turns.run(async () => {
    const reclaimed = await leaseScope(params.lease, () =>
      reclaimOf(params.repository, params.held),
    );
    if (reclaimed !== undefined) params.setCurrent(reclaimed);
    return reclaimed;
  });
  if (next === undefined) {
    params.onLost(leaseTakenWhileYieldedError(params.leaseExecutionId));
    return;
  }
  params.onApplied(next, sentAt);
  await reportTake(params.taking.events, next, reclaimedOf(params.take));
}
