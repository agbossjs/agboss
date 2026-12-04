import { keptOf, type Progress } from "./erase-report.js";
import { EraseStatus, type EraseReport, type KeptReport } from "./erase-types.js";
import type { EraseSurface } from "./erase-surface.js";

/** The report of an actor request (#1471): the stores' counts and the pseudonym, never the id. */

const NOTICE_ACTOR =
  "only the identity is replaced (actor.id and assignees, and the organisation when asked): the decisions, their times and the free text an actor wrote stay, and so does every other owner's data";

/** What an actor report is about: the tenant and the pseudonym that replaced the actor. */
export interface ActorAt {
  readonly tenantId: string;
  readonly pseudonym: string;
}

/** The report of an actor request. */
export function actorReported(
  job: { readonly jobId: string; readonly status: EraseStatus },
  at: ActorAt,
  parts: { readonly progress: Progress; readonly kept: readonly KeptReport[] },
): EraseReport {
  return {
    jobId: job.jobId,
    status: job.status,
    selector: { tenantId: at.tenantId, actorPseudonym: at.pseudonym },
    trees: { total: 0, cancelled: 0, notSelected: 0 },
    stores: parts.progress.stores,
    kept: parts.kept,
    unfinishedUndo: [],
    notices: [NOTICE_ACTOR],
    outOfReach: {
      tracingBackend: true,
      logs: true,
      backups: true,
      inFlightObjectStoragePuts: true,
      gitEvalCases: {
        selector: `--tenant ${at.tenantId} --actor ${at.pseudonym}`,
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
  notice: string | undefined,
): EraseReport {
  const report = actorReported({ jobId: "", status: EraseStatus.DryRun }, at, {
    progress: { cancelled: 0, stores: {}, unfinishedUndo: [] },
    kept: keptOf(surface),
  });
  return notice === undefined ? report : { ...report, notices: [...report.notices, notice] };
}
