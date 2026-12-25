import { fencedRefusalOf, scopeKeyOf } from "../app/lease-lost.js";
import type { WithdrawalLease } from "./child-queue-results.js";

/** The refusal of a withdrawal whose lease the store did not find held at its token (#1897); nothing while it is. */
export function refusedUnlessHeld(
  tenantId: string,
  { leaseExecutionId, token }: WithdrawalLease,
  isHeld: boolean,
  observedToken: number | undefined,
): void {
  if (isHeld) return;
  throw fencedRefusalOf({
    scopeKey: scopeKeyOf(tenantId, leaseExecutionId),
    token,
    observedToken,
  });
}
