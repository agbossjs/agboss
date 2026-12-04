import {
  ErasureKind,
  ErasureStatus,
  type ErasureJob,
} from "../infrastructure/execution-erasure.js";
import { actorReported } from "./erase-actor-report.js";
import { keptOf, progressOf } from "./erase-report.js";
import { ErasureError, ErasureNoKeyError } from "./erase-scope.js";
import { EraseStatus, type EraseReport } from "./erase-types.js";
import { RUNNER_LEASE, anonymisablesOf, save, type EraseSurface } from "./erase-surface.js";

/** Running an actor job, and reading it back (#1471): any instance that holds the key can finish it. */

export const noKey = (): ErasureNoKeyError =>
  new ErasureNoKeyError(
    "an actor cannot be anonymised here: name @DatabaseStorage({ anonymisationSecret }) or piiSecret, the same on every instance",
  );

/** Runs the actor job if this instance can take it (its runner lease is free), else says another instance runs it. */
export async function actorJobRun(surface: EraseSurface, opened: ErasureJob): Promise<EraseReport> {
  const { selector } = opened;
  if (selector.kind !== ErasureKind.Actor) throw new ErasureError("not an actor request");
  const ring = surface.keyring;
  if (ring === undefined) throw noKey();
  const { tenantId } = selector;
  const kept = keptOf(surface);
  const rewrite = await surface.leases.actorRewriteOf(tenantId, [selector.lookupHash]);
  if (rewrite === undefined)
    throw new ErasureError("this actor request has no rewrite on record: it cannot be finished");
  const at = { tenantId, pseudonym: rewrite.pseudonym };
  const job = await surface.leases.claimErasure(opened.jobId, RUNNER_LEASE);
  if (job === undefined)
    return actorReported({ jobId: opened.jobId, status: EraseStatus.Running }, at, {
      progress: progressOf(opened.state),
      kept,
    });
  const actorId =
    job.sealedActorId === undefined ? undefined : ring.unseal(job.sealedActorId, job.jobId);
  if (actorId === undefined)
    throw new ErasureError(
      "the actor of this request cannot be read: the key it was sealed under is not this instance's",
    );
  let progress = progressOf(job.state);
  for (const [name, store] of anonymisablesOf(surface)) {
    if (name in progress.stores) continue;
    const counts = await store.anonymiseActor({ tenantId, actorId, keyring: ring, rewrite });
    progress = {
      ...progress,
      stores: {
        ...progress.stores,
        [name]: { erased: {}, tombstoned: {}, cleared: {}, anonymised: counts, notSelected: [] },
      },
    };
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
  const report = actorReported({ jobId: job.jobId, status: EraseStatus.Completed }, at, {
    progress,
    kept,
  });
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
