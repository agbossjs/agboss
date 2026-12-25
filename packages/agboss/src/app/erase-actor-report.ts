import { EMPTY, keptOf, type Progress } from "./erase-report.js";
import { EraseStatus, type EraseReport, type KeptReport } from "./erase-types.js";
import type { EraseSurface } from "./erase-surface.js";

/** The report of an actor request (#1471): the stores' counts and the pseudonym, never the id. */

const NOTICE_ACTOR =
  "only the identity is replaced (actor.id and assignees, and the organisation when asked): the decisions, their times and the free text an actor wrote stay, and so does every other owner's data; the external reference a channel gave a pause the actor answered or was assigned to is removed once the pause is closed, and an open pause keeps it until then; an id that is also an owner's (thread owner, tree owner, a cancel's actor) is not an actor's here: erase it with the owner selector. This is keyed pseudonymisation (GDPR Art. 4(5)): while an instance holds the anonymisationSecret / piiSecret, a low-entropy id (a staff number, an e-mail address) can be checked by brute force; it is irreversible only once the key is rotated out and destroyed (use a dedicated anonymisationSecret and high-entropy opaque actor ids)";

/** What an actor report is about: the tenant and the pseudonym that replaced the actor. */
export interface ActorAt {
  readonly tenantId: string;
  readonly pseudonym: string;
}

/** The report of an actor request. */
export function actorReported(
  job: { readonly jobId: string; readonly status: EraseStatus },
  at: ActorAt,
  parts: {
    readonly progress: Progress;
    readonly kept: readonly KeptReport[];
    /** What the run found besides the counts. */
    readonly notices?: readonly string[];
  },
): EraseReport {
  return {
    jobId: job.jobId,
    status: job.status,
    selector: { tenantId: at.tenantId, actorPseudonym: at.pseudonym },
    trees: { total: 0, cancelled: 0, notSelected: 0 },
    stores: parts.progress.stores,
    kept: parts.kept,
    unfinishedUndo: [],
    forks: [],
    notices: [NOTICE_ACTOR, ...(parts.notices ?? [])],
    outOfReach: {
      tracingBackend: true,
      logs: true,
      backups: true,
      inFlightObjectStoragePuts: true,
      gitEvalCases: {
        // the files of a project name a tenant, never an actor by the pseudonym: `agboss eval find-provenance --tenant`
        selector: `--tenant ${at.tenantId}`,
        erasedExecutionCount: 0,
        erasedThreadCount: 0,
        sampleExecutionIds: [],
        sampleThreadIds: [],
        truncated: false,
      },
    },
  };
}

/** The report of a dry run: nothing changed, no job; the open pauses a request would refuse on or move are said. */
export function actorDryReport(
  surface: EraseSurface,
  at: ActorAt,
  notices: readonly (string | undefined)[],
): EraseReport {
  return actorReported({ jobId: "", status: EraseStatus.DryRun }, at, {
    progress: EMPTY,
    kept: keptOf(surface),
    notices: notices.filter((notice) => notice !== undefined),
  });
}
