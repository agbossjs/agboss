import type { ActorKeyring } from "../infrastructure/actor-keys.js";
import {
  ErasureKind,
  ErasureStatus,
  type ActorAnonymisation,
  type ActorRewriteRecord,
  type ErasureJob,
} from "../infrastructure/execution-erasure.js";
import { actorReported } from "./erase-actor-report.js";
import { isRecord, parsedJson } from "./erase-json.js";
import { keptOf, progressOf, type Progress } from "./erase-report.js";
import { ErasureError, ErasureNoKeyError } from "./erase-scope.js";
import {
  keptReferencesNotices,
  keptReferencesOf,
  latePausesNotice,
  openPausesOf,
  type KeptReferences,
  type OpenPause,
} from "./erase-actor-pauses.js";
import { residueOf, withResidue } from "./erase-scrub.js";
import { EraseStatus, type EraseReport } from "./erase-types.js";
import { SYSTEM_ERASURE_ACTOR } from "./erase-system-actor.js";
import {
  answeredBy,
  claimedJob,
  anonymisablesOf,
  save,
  type EraseSurface,
} from "./erase-surface.js";

/** Running an actor job, and reading it back (#1471): any instance that holds the key can finish it. */

export const noKey = (): ErasureNoKeyError =>
  new ErasureNoKeyError(
    "an actor cannot be anonymised here: name @DatabaseStorage({ anonymisationSecret }) or piiSecret, the same on every instance",
  );

/** How many open pauses the request moved before it was opened (its options, JSON without an id); none when unreadable. */
export function movedPausesOf(options: string): number {
  const parsed = parsedJson(options);
  const moved = isRecord(parsed) ? parsed.reassignedPauses : undefined;
  return typeof moved === "number" ? moved : 0;
}

/** The sentence a report says of the pauses the request moved: who moved them and that the target's permit was past. */
const movedNotice = (count: number): string | undefined =>
  count === 0
    ? undefined
    : `${String(count)} open ${count === 1 ? "pause" : "pauses"} reassigned to reassignOpenPausesTo as ${SYSTEM_ERASURE_ACTOR} (the target's permitReassign was bypassed): the erased actor was ${count === 1 ? "its" : "their"} one assignee`;

/** What the run says besides the counts: the pauses it moved, the ones opened while it ran, the open ones that keep a reference. */
const noticesOf = (
  options: string,
  open: readonly OpenPause[],
  keeping: KeptReferences,
): readonly string[] =>
  [
    movedNotice(movedPausesOf(options)),
    latePausesNotice(open),
    ...keptReferencesNotices(keeping, open),
  ].filter((notice) => notice !== undefined);

/** The organisation flag an actor job was opened with (its options, JSON without an id); anything unreadable is "no". */
export function isOrgRequested(options: string): boolean {
  const parsed = parsedJson(options);
  return isRecord(parsed) && parsed.anonymiseOrgId === true;
}

/**
 * The rewrite an actor job runs with. Normally the one on record. When it is gone (a tenant erasure took the rewrites
 * of its actors) the job is rebuilt from the id its seal holds and the current key; with no key that opens the seal,
 * the job is left, untouched, for an instance whose key opens it.
 */
async function rewriteOfJob(
  surface: EraseSurface,
  ring: ActorKeyring,
  job: {
    readonly selector: { readonly tenantId: string; readonly lookupHash: string };
    readonly options: string;
  },
  actorId: string | undefined,
): Promise<ActorRewriteRecord> {
  const { selector } = job;
  const recorded = await surface.leases.actorRewriteOf(selector.tenantId, [selector.lookupHash]);
  if (recorded !== undefined) return recorded;
  // never ended from here: a wrong or missing key looks the same as a lost one, and ending the job would leave the raw id
  // in place. A tenant's erasure ends its actor jobs itself, in its own transaction.
  if (actorId === undefined)
    throw new ErasureError(
      "this actor request has no rewrite on record and its actor cannot be read with this instance's key: it is left for an instance whose key opens it",
    );
  const [rebuilt] = ring.rewritesOf(selector.tenantId, actorId, {
    pseudonym: ring.pseudonymOf(selector.tenantId, actorId),
    anonymiseOrgId: isOrgRequested(job.options),
  });
  return rebuilt;
}

/** Every store that names actors told, one saved step each; one that an earlier runner told is passed over. */
async function anonymisedIn(
  surface: EraseSurface,
  job: ErasureJob,
  request: ActorAnonymisation,
): Promise<Progress> {
  let progress = progressOf(job.state);
  for (const [name, store] of anonymisablesOf(surface)) {
    if (name in progress.stores) continue;
    const counts = answeredBy(name, "anonymiseActor", await store.anonymiseActor(request));
    progress = {
      ...progress,
      stores: {
        ...progress.stores,
        [name]: { erased: {}, tombstoned: {}, cleared: {}, anonymised: counts, notSelected: [] },
      },
    };
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
  return progress;
}

/** Runs the actor job if this instance can take it (its runner lease is free), else says another instance runs it. */
export async function actorJobRun(surface: EraseSurface, opened: ErasureJob): Promise<EraseReport> {
  const { selector } = opened;
  if (selector.kind !== ErasureKind.Actor) throw new ErasureError("not an actor request");
  const ring = surface.keyring;
  if (ring === undefined) throw noKey();
  const { tenantId } = selector;
  const kept = keptOf(surface);
  // the seal is read before the runner's lease is taken: an instance whose key cannot open it never holds the lease
  // against one whose key can
  const actorId =
    opened.sealedActorId === undefined
      ? undefined
      : ring.unseal(opened.sealedActorId, opened.jobId);
  const rewrite = await rewriteOfJob(surface, ring, { selector, options: opened.options }, actorId);
  const at = { tenantId, pseudonym: rewrite.pseudonym };
  if (actorId === undefined)
    throw new ErasureError(
      "the actor of this request cannot be read: the key it was sealed under is not this instance's",
    );
  const job = await claimedJob(surface, opened.jobId);
  if (job === undefined)
    return actorReported({ jobId: opened.jobId, status: EraseStatus.Running }, at, {
      progress: progressOf(opened.state),
      kept,
    });
  const progress = await anonymisedIn(surface, job, { tenantId, actorId, keyring: ring, rewrite });
  // a pause opened by a run in flight after the pauses were looked at: only the pseudonym can answer it
  const open = await openPausesOf(surface, tenantId, rewrite.pseudonym);
  const keeping = await keptReferencesOf(surface, tenantId, new Set([actorId, rewrite.pseudonym]));
  const report = withResidue(
    actorReported({ jobId: job.jobId, status: EraseStatus.Completed }, at, {
      progress,
      kept,
      notices: noticesOf(job.options, open, keeping),
    }),
    await residueOf(surface),
  );
  if (!(await surface.leases.finishErasure(job, JSON.stringify(report))))
    throw new ErasureError("another instance took this erasure over: call it again for its report");
  return report;
}

/** The report a job row of an actor request gives (`app.erasureStatus`): the final one once completed, else its progress. */
export async function actorJobReport(surface: EraseSurface, job: ErasureJob): Promise<EraseReport> {
  const { selector } = job;
  if (selector.kind !== ErasureKind.Actor) throw new ErasureError("not an actor request");
  const rewrite = await surface.leases.actorRewriteOf(selector.tenantId, [selector.lookupHash]);
  const status =
    job.status === ErasureStatus.Completed
      ? EraseStatus.Completed
      : job.status === ErasureStatus.Cancelled
        ? EraseStatus.Cancelled
        : EraseStatus.Running;
  return actorReported(
    { jobId: job.jobId, status },
    { tenantId: selector.tenantId, pseudonym: rewrite?.pseudonym ?? "" },
    { progress: progressOf(job.state), kept: keptOf(surface) },
  );
}
