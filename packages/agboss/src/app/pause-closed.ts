import { PauseError } from "../core/error-families/pause-errors.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { closedAtOf, pauseClosedReasonOf } from "../infrastructure/pause-closing.js";
import { copyOfOptional, isDeadlineDue } from "../infrastructure/instants.js";
import type { Clock } from "../infrastructure/clock.js";
import {
  PauseClosedReason,
  pauseKeyOf,
  PauseStatus,
  type PauseRecord,
} from "../infrastructure/pause-record.js";

/**
 * The refusal of an answer to a pause that is not waiting (#939): the record read now says why it
 * closed and when (a pending one past its deadline is `Expired` whatever the sweep did yet); a
 * record the retention removed meanwhile is an unknown pause.
 */
export async function pauseClosed(
  pauses: Pick<PausedExecutionRepository, "findByTenantIdAndPauseId">,
  pause: Pick<PauseRecord, "tenantId" | "pauseId">,
  at: Date,
): Promise<PauseError.Closed | PauseError.UnknownPause> {
  const { tenantId, pauseId } = pause;
  const record = await pauses.findByTenantIdAndPauseId(tenantId, pauseId);
  if (record === undefined)
    return new PauseError.UnknownPause({
      message: `tenant ${tenantId} has no pause ${pauseKeyOf(tenantId, pauseId)}`,
    });
  const reason = pauseClosedReasonOf(record, at);
  if (reason === undefined) {
    // refused by the store while it still reads pending: its deadline passed on the store's clock
    const closedAt = copyOfOptional(record.expiresAt) ?? at;
    return new PauseError.Closed({
      pauseId,
      tenantId,
      reason: PauseClosedReason.Expired,
      closedAt,
    });
  }
  const closedAt = copyOfOptional(closedAtOf(record) ?? record.expiresAt) ?? at;
  return new PauseError.Closed({ pauseId, tenantId, reason, closedAt });
}

/** The pause open and not yet past its deadline, or why it is not. */
export async function assertPauseOpen(
  parts: { readonly pauses: PausedExecutionRepository; readonly clock: Clock },
  pause: PauseRecord,
): Promise<void> {
  const isDue = isDeadlineDue(pause.expiresAt, parts.clock.now());
  if (pause.status !== PauseStatus.Pending || isDue)
    throw await pauseClosed(parts.pauses, pause, parts.clock.now());
}
