import type { ActorKeyring } from "../infrastructure/actor-keys.js";
import { ErasureKind, type ActorRewriteRecord } from "../infrastructure/execution-erasure.js";
import { actorDryReport } from "./erase-actor-report.js";
import { changedNothing, duringChange, withinChange } from "../core/made-change.js";
import {
  keptReferencesNotices,
  keptReferencesOf,
  openPausesOf,
  type OpenPause,
} from "./erase-actor-pauses.js";
import { actorJobRun, isOrgRequested, noKey } from "./erase-actor-run.js";
import { census, ErasureBlockedByPausesError, ErasureError } from "./erase-scope.js";
import type { ActorSelection, EraseOptions, EraseReport } from "./erase-types.js";
import { anonymisablesOf, sourcesOf, type EraseSurface } from "./erase-surface.js";

/**
 * An actor request (#1471, ADR-0037, #1453 decisions 46, 118 and 122): the actor's identity — who answered a pause, who
 * was assigned, who gave a command — is replaced by one deterministic, tenant-scoped, one-way pseudonym in every store
 * that names it. Nothing is deleted, no start is blocked and no tree is cancelled: it has no phase 1. The request is
 * the same durable job as the others, started in phase 2: its job row holds the actor's lookup hash (never the id) and
 * the id sealed under the job for as long as the job runs, and opens the rewrite the stores' write guard reads in the
 * same transaction. Every store is told, one saved step each, so a crash is finished by any instance.
 */

/** The options an actor job keeps (JSON, no id): what a resuming instance needs besides the rewrite row. */
const optionsText = (options: EraseOptions, moved: number): string =>
  JSON.stringify({ anonymiseOrgId: options.anonymiseOrgId === true, reassignedPauses: moved });

/** Every text an actor request names is a non-empty one; the tenant it is for. */
function checked(selection: ActorSelection, options: EraseOptions): string {
  const tenantId = selection.tenantId ?? "default";
  const names: Record<string, unknown> = {
    tenantId,
    actorId: selection.actorId,
    ...(options.reassignOpenPausesTo === undefined
      ? {}
      : { reassignOpenPausesTo: options.reassignOpenPausesTo }),
  };
  for (const [name, value] of Object.entries(names))
    if (typeof value !== "string" || value === "")
      throw new ErasureError(`${name} is a non-empty text`);
  if (options.reassignOpenPausesTo === selection.actorId)
    throw new ErasureError("reassignOpenPausesTo is another assignee than the actor");
  return tenantId;
}

/**
 * What the rewrite of the actor is, under every key the instance holds: a pseudonym once given is kept (under either
 * key), the organisation's flag only rises. The first record is the current key's.
 */
async function rewriteOf(
  surface: EraseSurface,
  ring: ActorKeyring,
  at: { readonly tenantId: string; readonly actorId: string },
  options: EraseOptions,
): Promise<readonly [ActorRewriteRecord, ...ActorRewriteRecord[]]> {
  const existing = await surface.leases.actorRewriteOf(
    at.tenantId,
    ring.lookupHashesOf(at.tenantId, at.actorId),
  );
  return ring.rewritesOf(at.tenantId, at.actorId, {
    pseudonym: existing?.pseudonym ?? ring.pseudonymOf(at.tenantId, at.actorId),
    anonymiseOrgId: options.anonymiseOrgId === true || existing?.anonymiseOrgId === true,
  });
}

/**
 * The sentence a dry run adds about the executions the actor's id is an owner of: an owner key is not an actor's, the
 * request leaves it (the owner selector erases it). None when there are none.
 */
async function ownerNoticeOf(
  surface: EraseSurface,
  at: { readonly tenantId: string; readonly actorId: string },
): Promise<string | undefined> {
  const { total, threads } = await census(sourcesOf(surface), {
    kind: ErasureKind.Owner,
    tenantId: at.tenantId,
    ownerId: at.actorId,
  });
  return total === 0
    ? undefined
    : `this id is also an owner: ${String(total)} execution ${total === 1 ? "tree" : "trees"} and ${String(threads.size)} ${threads.size === 1 ? "thread" : "threads"} keep it as their owner key (the thread owner, the tree's owner, the actor of a cancel) — this request does not replace it, the owner selector erases it`;
}

/** The sentence a dry run adds about the pauses the actor is the one assignee of; none when there are none. */
const soleNoticeOf = (count: number, options: EraseOptions): string | undefined =>
  count === 0
    ? undefined
    : options.reassignOpenPausesTo === undefined
      ? `${String(count)} open ${count === 1 ? "pause names" : "pauses name"} this actor as the one assignee: the request is refused until they are reassigned or reassignOpenPausesTo is given`
      : `${String(count)} open ${count === 1 ? "pause" : "pauses"} would be reassigned to reassignOpenPausesTo`;

/** The pauses that could not be moved, and those of them whose move failed with no refusal: it may have been made. */
interface Unmoved {
  readonly refused: readonly string[];
  readonly unclear: readonly string[];
}

/** Moves each pause to `to`, as the system actor (Decision 136); the ones that failed. */
async function moveAll(
  reassign: NonNullable<EraseSurface["reassign"]>,
  at: { readonly tenantId: string; readonly sole: readonly OpenPause[] },
  to: string,
): Promise<Unmoved> {
  const refused: string[] = [];
  const unclear: string[] = [];
  for (const { pauseId } of at.sole)
    try {
      await reassign(at.tenantId, pauseId, to);
    } catch (error) {
      refused.push(pauseId);
      if (!changedNothing(error)) unclear.push(pauseId);
    }
  return { refused, unclear };
}

/** The refusal that names the pauses that were not moved, and those it cannot tell of (#1626). */
const notMoved = ({ refused, unclear }: Unmoved): ErasureError =>
  new ErasureError(
    `${String(refused.length)} open ${refused.length === 1 ? "pause" : "pauses"} could not be moved (${refused.join(", ")}): the request was refused before anything was anonymised; the pauses already moved stay moved${unclear.length === 0 ? "" : `; whether ${unclear.join(", ")} moved is not known`}`,
  );

/**
 * Moves the pauses the actor is the one assignee of, or refuses the request naming them: before anything is anonymised.
 * How many moved; a pause that cannot be moved (its tree is held, it closed) refuses the request with its id — the ones
 * already moved stay moved, and then, or when a move may have been made, the error is not one of a request that changed nothing.
 */
async function movedOrRefused(
  surface: EraseSurface,
  at: { readonly tenantId: string; readonly sole: readonly OpenPause[] },
  to: string | undefined,
): Promise<number> {
  if (at.sole.length === 0) return 0;
  if (to === undefined)
    throw new ErasureBlockedByPausesError(at.sole.map((pause) => pause.pauseId));
  if (surface.reassign === undefined)
    throw new ErasureError("this instance cannot reassign pauses");
  const unmoved = await moveAll(surface.reassign, at, to);
  if (unmoved.refused.length === 0) return at.sole.length;
  const error = notMoved(unmoved);
  const nothingMoved = unmoved.refused.length === at.sole.length && unmoved.unclear.length === 0;
  throw nothingMoved ? error : duringChange(error);
}

/**
 * `app.eraseData({ actorId })`: refused first when the actor is the one assignee of open pauses (unless
 * `reassignOpenPausesTo` moves them), then the job opened with the rewrite, then run. A dry run changes nothing.
 */
export async function eraseActorIn(
  surface: EraseSurface,
  selection: ActorSelection,
  options: EraseOptions = {},
): Promise<EraseReport> {
  const tenantId = checked(selection, options);
  const { actorId } = selection;
  const ring = surface.keyring;
  if (ring === undefined) throw noKey();
  anonymisablesOf(surface);
  const rewrites = await rewriteOf(surface, ring, { tenantId, actorId }, options);
  const [rewrite] = rewrites;
  const open = await openPausesOf(surface, tenantId, actorId);
  const sole = open.filter((pause) => pause.isSoleAssignee);
  if (options.dryRun === true)
    return actorDryReport(surface, { tenantId, pseudonym: rewrite.pseudonym }, [
      soleNoticeOf(sole.length, options),
      ...keptReferencesNotices(
        await keptReferencesOf(surface, tenantId, new Set([actorId, rewrite.pseudonym])),
        open,
      ),
      await ownerNoticeOf(surface, { tenantId, actorId }),
    ]);
  const moved = await movedOrRefused(surface, { tenantId, sole }, options.reassignOpenPausesTo);
  return withinChange(() =>
    openedAndRun(surface, { selection, tenantId, rewrites, moved }, options),
  );
}

/** The job opened with the rewrite — the open pauses may have moved already — and run. */
async function openedAndRun(
  surface: EraseSurface,
  at: {
    readonly selection: ActorSelection;
    readonly tenantId: string;
    readonly rewrites: readonly [ActorRewriteRecord, ...ActorRewriteRecord[]];
    readonly moved: number;
  },
  options: EraseOptions,
): Promise<EraseReport> {
  const { selection, tenantId, rewrites, moved } = at;
  const ring = surface.keyring;
  // Stryker disable next-line ConditionalExpression: equivalent: eraseActorIn checks surface.keyring !== undefined before calling openedAndRun and EraseSurface.keyring is readonly
  if (ring === undefined) throw noKey();
  const [rewrite] = rewrites;
  const jobId = surface.newJobId();
  const opened = await surface.leases.openErasure({
    jobId,
    selector: { kind: ErasureKind.Actor, tenantId, lookupHash: rewrite.lookupHash },
    options: optionsText(options, moved),
    actor: { sealedActorId: ring.seal(selection.actorId, jobId), rewrites },
  });
  // a request for the organisation made while the actor's job already runs without it is refused: its stores may be done
  if (options.anonymiseOrgId === true && !isOrgRequested(opened.options))
    throw new ErasureError(
      "a request for this actor is already running without its organisation: ask again for the organisation once it has completed",
    );
  return actorJobRun(surface, opened);
}
