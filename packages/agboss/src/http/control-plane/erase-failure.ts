import { ErasureAbandonNotKeptError } from "../../app/erase-options.js";
import {
  ErasureTreesFailedError,
  SAMPLE,
  type ErasureBlockedByPausesError,
} from "../../app/erase-scope.js";
import { answerForChange } from "./failure.js";
import { holdsCapability, reachesTenant } from "./rbac.js";
import { ControlPlaneRefusal, type FailedErasure } from "./refusal.js";
import type { ControlPlanePrincipal } from "./types.js";

/** What an erasure's failure names besides its code (#1626): ids only, and only to a caller who may act on them. */

/**
 * An actor's open pauses refuse its erasure. Their ids are named to a caller who may hold them (`pause:capability`); an `eraser` may
 * not, and is told the refusal alone.
 */
function namingPauses(principal: ControlPlanePrincipal, error: unknown): Error {
  const refusal = answerForChange(error);
  if (
    refusal.code !== "erasure.blocked-by-open-pauses" ||
    refusal.mayHaveRun ||
    !holdsCapability(principal, "pause:capability")
  )
    return error as Error;
  const { pauseIds } = error as ErasureBlockedByPausesError;
  return new ControlPlaneRefusal(refusal.status, refusal.code, refusal.message, { pauseIds });
}

/** What an error says of the request it left open: its id and the executions it failed at, never what they failed on. */
function erasureOf(error: unknown): FailedErasure | undefined {
  if (error instanceof ErasureAbandonNotKeptError) return { jobId: error.jobId };
  if (!(error instanceof ErasureTreesFailedError)) return undefined;
  const { jobId, executionIds } = error;
  return { jobId, executionIds: executionIds.slice(0, SAMPLE), total: executionIds.length };
}

/** A request left open is named to a caller who may erase in its tenant; to any other the refusal is as it would be without it. */
function namingErasure(
  principal: ControlPlanePrincipal,
  tenantId: string | undefined,
  error: unknown,
): Error {
  const erasure = erasureOf(error);
  if (
    erasure === undefined ||
    tenantId === undefined ||
    !holdsCapability(principal, "erase") ||
    !reachesTenant(principal.allowedTenants, tenantId)
  )
    return error as Error;
  const { status, code, message, mayHaveRun } = answerForChange(error);
  return new ControlPlaneRefusal(status, code, message, { mayHaveRun, erasure, cause: error });
}

/** An erasure's failure as this caller is told it. */
export const namedFailure = (
  principal: ControlPlanePrincipal,
  tenantId: string | undefined,
  error: unknown,
): Error => namingErasure(principal, tenantId, namingPauses(principal, error));

/**
 * What the last line of a streamed erasure that failed says: the status went with the first line, so the request left open is
 * named here as a refusal names it — its code, its ids, whether the change may have been made. Of any other error, only the latter.
 */
export function lastLineFactsOf(
  error: unknown,
  isDryRun: boolean,
): Readonly<Record<string, unknown>> {
  if (error instanceof ControlPlaneRefusal && error.erasure !== undefined) {
    const { code, mayHaveRun, erasure } = error;
    return { code, ...(mayHaveRun ? { mayHaveRun } : {}), ...erasure };
  }
  return isDryRun ? {} : { mayHaveRun: true };
}
