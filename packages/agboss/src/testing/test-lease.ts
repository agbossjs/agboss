import type { Class } from "../components/injection.js";
import type { FrameLease } from "../flow/context/frame.js";
import type { Clock } from "../infrastructure/clock.js";
import { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { seconds } from "../units/index.js";

/**
 * Takes the lease a test's frame fences with (#995) in the application's own lease store, held
 * until its `trustedUntil`: what a store-backed fenced effect checks it against, as the unit
 * runners do (`UnitFencedEffects`). Returns what gives it back once the call ended.
 */
export async function holdTestLease(
  container: { readonly get: <T>(token: Class<T>) => T },
  lease: FrameLease,
  clock: Clock,
): Promise<() => Promise<void>> {
  const leases = container.get(ExecutionLeaseRepository);
  const length = seconds(Math.max(0, lease.trustedUntil - clock.now().getTime()) / 1000);
  const held = await leases.acquire(lease.tenantId, lease.leaseExecutionId, length);
  return async () => {
    if (held !== undefined) await leases.release(held);
  };
}
