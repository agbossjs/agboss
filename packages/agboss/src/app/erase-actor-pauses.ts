import { isActorPauseSource } from "../infrastructure/execution-erasure.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { PauseStatus, type PauseRecord } from "../infrastructure/pause-record.js";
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

const shownIds = (pauseIds: readonly string[]): string =>
  `${pauseIds.slice(0, SHOWN).join(", ")}${pauseIds.length > SHOWN ? ", …" : ""}`;

/** How many pending pauses one read takes. */
const PAGE = 200;

/** The listing every pause store has (`PausedExecutionRepository`). */
type PausePages = Pick<PausedExecutionRepository, "findPageByTenantId">;

const isPausePages = (store: object): store is PausePages =>
  typeof Reflect.get(store, "findPageByTenantId") === "function";

/** Whether one of `ids` is assigned to the pause or ever was: a move in place keeps the reference, and only the trail knows who had it. */
const wasOf = ({ assignees, trail }: PauseRecord, ids: ReadonlySet<string>): boolean =>
  [assignees, ...trail.map((entry) => entry.assignees)].some(
    (list) => list?.some((one) => ids.has(one)) === true,
  );

/** The open pauses that keep a reference, by id; `isComplete`: every open pause of the tenant could be read. */
export interface KeptReferences {
  readonly pauseIds: readonly string[];
  readonly isComplete: boolean;
}

/** The ids of the store's open pauses that keep a reference and were ever asked of one of `ids`, put into `found` as they are read. */
async function searched(
  store: PausePages,
  tenantId: string,
  ids: ReadonlySet<string>,
  found: string[],
): Promise<void> {
  const filter = { statuses: [PauseStatus.Pending] };
  let after: string | undefined;
  do {
    const page = await store.findPageByTenantId(tenantId, filter, PAGE, after);
    for (const pause of page.pauses)
      if (pause.externalRef !== undefined && wasOf(pause, ids)) found.push(pause.pauseId);
    after = page.next;
  } while (after !== undefined);
}

/**
 * The open pauses that keep a reference and were ever asked of the actor (its id or its pseudonym), moved to somebody else or
 * not. No index leads from an earlier assignee to a pause, so the tenant's pending pauses are read page by page. It only
 * informs: a pause that cannot be read, which may be anybody's, ends the search and never the request.
 */
export async function keptReferencesOf(
  surface: EraseSurface,
  tenantId: string,
  ids: ReadonlySet<string>,
): Promise<KeptReferences> {
  const pauseIds: string[] = [];
  let isComplete = true;
  for (const store of Object.values(surface.stores)) {
    const target = targetOf(store);
    if (!isActorPauseSource(target) || !isPausePages(target)) continue;
    try {
      await searched(target, tenantId, ids, pauseIds);
    } catch {
      isComplete = false;
    }
  }
  return { pauseIds, isComplete };
}

/** That the list is not whole; `open`, the actor's own open pauses, are known by id even then. Never why: an error may quote a row. */
function notWholeNotice(pauseIds: readonly string[], open: readonly OpenPause[]): string {
  const unread = open.map((pause) => pause.pauseId).filter((id) => !pauseIds.includes(id));
  const own = unread.length === 0 ? "" : ` (the actor's own: ${shownIds(unread)})`;
  return `the open pauses that keep an external reference could not all be listed: one that is not named above may keep a reference that names the actor until it closes${own}; repeat the request to list them again`;
}

/**
 * The sentences for the open pauses that keep a reference: whoever is assigned now answers by it, and it goes when the pause
 * closes; and that not all of them could be listed.
 */
export function keptReferencesNotices(
  { pauseIds, isComplete }: KeptReferences,
  open: readonly OpenPause[],
): readonly string[] {
  const [keep, closes] =
    pauseIds.length === 1 ? ["pause keeps", "it closes"] : ["pauses keep", "they close"];
  const named = `${String(pauseIds.length)} open ${keep} the external reference a channel gave until ${closes} (${shownIds(pauseIds)}): the actor is or was one of the assignees, and the reference may name them`;
  return [
    ...(pauseIds.length === 0 ? [] : [named]),
    ...(isComplete ? [] : [notWholeNotice(pauseIds, open)]),
  ];
}

/**
 * The sentence for pauses a request left that only the pseudonym is assigned to — opened after the request looked, by
 * a run that was in flight: nobody can answer them as the actor, so they must be reassigned. None when there are none.
 */
export function latePausesNotice(pauses: readonly OpenPause[]): string | undefined {
  const sole = pauses.filter((pause) => pause.isSoleAssignee);
  if (sole.length === 0) return undefined;
  return `${String(sole.length)} open ${sole.length === 1 ? "pause has" : "pauses have"} only the anonymised actor as the one assignee (opened while the request ran: ${shownIds(sole.map((pause) => pause.pauseId))}): reassign ${sole.length === 1 ? "it" : "them"} (app.reassignPause)`;
}
