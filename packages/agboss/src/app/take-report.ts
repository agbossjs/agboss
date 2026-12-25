import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { ExecutionLease } from "../infrastructure/execution-lease.repository.js";
import type { AuditLogWriter, LeaseTake } from "./execution-leases.js";
import { scopeKeyOf } from "./lease-lost.js";

/** Whether a take of `lease` is a takeover the audit log records. */
const isReported = (lease: ExecutionLease, take: LeaseTake | undefined): take is LeaseTake =>
  take !== undefined && (lease.takenOverFrom !== undefined || take.isTakeover === true);

/** The take without what its report reads of the tree. */
export const unreadTakeOf = (take: LeaseTake | undefined): LeaseTake | undefined =>
  take && { ...take, checkpointIdOf: undefined, traceparentOf: undefined };

/** Records the take of `lease` when it is a takeover (#501); never throws. */
export async function reportTake(
  events: AuditLogWriter | undefined,
  lease: ExecutionLease,
  take: LeaseTake | undefined,
): Promise<void> {
  if (events === undefined || !isReported(lease, take)) return;
  const checkpointId = await take.checkpointIdOf?.().catch((): undefined => undefined);
  const traceparent = await take.traceparentOf?.().catch((): undefined => undefined);
  const { recordTakeover } = await events.recording;
  await recordTakeover(events, {
    tenantId: lease.tenantId,
    rootExecutionId: take.rootExecutionId ?? lease.rootExecutionId,
    leaseExecutionId: lease.rootExecutionId,
    scopeKey: scopeKeyOf(lease.tenantId, lease.rootExecutionId),
    token: lease.token,
    holderInstanceId: lease.holderInstanceId,
    previousHolderInstanceId: lease.takenOverFrom?.holderInstanceId,
    previousToken: lease.takenOverFrom?.token,
    checkpointId,
    traceparent,
    reason: take.reason,
  });
}

/**
 * The take of a reclaim after a yield (#333 PR 4): always a takeover, at a new token, of the
 * tree `take` (the first take) named.
 */
export const reclaimedOf = (take: LeaseTake | undefined): LeaseTake => ({
  reason: LeaseTakeoverReason.Reclaimed,
  isTakeover: true,
  ...(take?.rootExecutionId === undefined ? {} : { rootExecutionId: take.rootExecutionId }),
});
