import { isActorPauseSource } from "../infrastructure/execution-erasure.js";
import type { EraseSurface } from "./erase-surface.js";
import { targetOf } from "./store-call-bound.js";

/** The open pauses an actor is assigned to (#1471), over the stores that tell. */

/** An open pause of the tenant that names the actor, and whether it is the one assignee. */
export interface OpenPause {
  readonly pauseId: string;
  readonly isSoleAssignee: boolean;
}

/** The pending pauses `actorId` is assigned to (an id, or the pseudonym that replaced it). */
export async function openPausesOf(
  surface: EraseSurface,
  tenantId: string,
  actorId: string,
): Promise<readonly OpenPause[]> {
  const found: OpenPause[] = [];
  for (const store of Object.values(surface.stores)) {
    const target = targetOf(store);
    if (isActorPauseSource(target)) found.push(...(await target.openPausesOf(tenantId, actorId)));
  }
  return found;
}

const SHOWN = 5;

/**
 * The sentence for pauses a request left that only the pseudonym is assigned to — opened after the request looked, by
 * a run that was in flight: nobody can answer them as the actor, so they must be reassigned. None when there are none.
 */
export function latePausesNotice(pauses: readonly OpenPause[]): string | undefined {
  const sole = pauses.filter((pause) => pause.isSoleAssignee);
  if (sole.length === 0) return undefined;
  const ids = sole.slice(0, SHOWN).map((pause) => pause.pauseId);
  return `${String(sole.length)} open ${sole.length === 1 ? "pause has" : "pauses have"} only the anonymised actor as the one assignee (opened while the request ran: ${ids.join(", ")}${sole.length > SHOWN ? ", …" : ""}): reassign ${sole.length === 1 ? "it" : "them"} (app.reassignPause)`;
}
