import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { isForOwnSnapshot } from "../resume/child-entries.js";
import { treeResumeOf, type TreeResume } from "../run/resume-map.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { AgentExecutionDeps } from "../run/types.js";
import { waitingPointsOf } from "../run/waiting-pauses.js";
import type { TreeRun } from "./tree-resume.js";

/**
 * The recorded answers of a tree that wait with a child (#1614): the worker that ran the child could not use them, so the child is kept
 * in the queue for a worker of the holder's snapshot (`remote-wait.ts`). Nobody took them, and nothing is wrong: a worker of that build takes both.
 */

/** The answers that wait with kept children. */
export interface KeptAnswers {
  /** Every pause below a kept child that a pass would hand down, a closed one too. */
  readonly pauseIds: ReadonlySet<string>;
  /** The recorded answers among them. */
  readonly pauses: readonly PauseRecord[];
}

/** What a tree that rests has to take, and what waits below it. */
export interface UntakenAnswers {
  readonly resume: TreeResume | undefined;
  readonly kept: KeptAnswers;
  /** A child is kept, or ended with nobody to tell: the tree is not at rest for good, though its last pass was. */
  readonly hasWorkBelow: boolean;
}

const NONE: KeptAnswers = { pauseIds: new Set(), pauses: [] };
const { Queued, Running, Answered, Failed } = ExecutionRecordStatus;

/** Which of the children on any instance are kept, and whether one ended that its parent's last pass still waited for. */
async function childrenBelow(
  deps: AgentExecutionDeps<string>,
  tenantId: string,
  executionIds: ReadonlySet<string>,
  isWaiting: boolean,
): Promise<{ readonly kept: ReadonlySet<string>; readonly hasEnded: boolean }> {
  const kept = new Set<string>();
  const atWork: readonly ExecutionRecordStatus[] = isWaiting ? [Queued] : [Queued, Running];
  let hasEnded = false;
  for (const id of executionIds) {
    const row = await deps.remoteChildren?.queue.findByTenantIdAndExecutionId(tenantId, id);
    if (row === undefined) continue;
    if (row.status === Answered || row.status === Failed) hasEnded = true;
    if (atWork.includes(row.status) && isForOwnSnapshot(row)) kept.add(id);
  }
  return { kept, hasEnded };
}

/**
 * The tree's untaken answers now. The children's rows are read before the pauses: a worker marks an answer taken before it settles its
 * row, so an answer that is untaken in the second read, of a child that was not kept in the first, reached no step.
 * `isWaiting`: only a child no worker claimed counts as kept.
 */
export async function untakenNow(
  deps: AgentExecutionDeps<string>,
  { tenantId, runId }: TreeRun,
  isWaiting = false,
): Promise<UntakenAnswers> {
  if (deps.pause === undefined) return { resume: undefined, kept: NONE, hasWorkBelow: false };
  const points = await waitingPointsOf(readingGraphOf(deps), { tenantId, runId });
  const children = await childrenBelow(deps, tenantId, points.remoteChildren, isWaiting);
  const { interrupts } = points;
  const records = await deps.pause.pauses.findAllByTenantIdAndRootExecutionId(tenantId, runId);
  const below = interrupts.filter(({ remote }) => remote?.some((id) => children.kept.has(id)));
  const kept = treeResumeOf(below, records);
  return {
    resume: treeResumeOf(interrupts, records),
    kept: kept === undefined ? NONE : { pauseIds: new Set(kept.pauseIds), pauses: kept.taken },
    hasWorkBelow: children.hasEnded || children.kept.size > 0,
  };
}
