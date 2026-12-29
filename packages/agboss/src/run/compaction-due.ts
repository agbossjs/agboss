import { TurnLimit } from "../config/types.js";
import { keptHistoryOf, type CompactionInUse, type MemoryPlan } from "../memory/plan.js";
import {
  storedSummaryBytes,
  storedTurnBytes,
  turnsPastLimits,
  type Summary,
  type Turn,
} from "../turns/index.js";
import type { CompactionRun } from "./compaction.js";
import { isTurn } from "./turns.js";
import type { AgentExecutionDeps } from "./types.js";

/**
 * Which turns a compaction summarises now (#120 PR 3, #1661): those older than its window once enough of them have gathered,
 * those the thread's `keptHistory` is about to remove at once, and none past a turn that has not ended yet.
 */

/**
 * How many finished turns wait behind one that is still running, paused or queued before the compaction goes on without it: a
 * pause may last for weeks, and until then every reader sees the turns that wait in full. What such a turn answers later is
 * then not in a summary; readers see it only while it is within their window.
 */
export const MOST_TURNS_HELD = 20;

const isLive = ({ status }: Turn): boolean =>
  status === "running" || status === "paused" || status === "queued";

/**
 * The turns due, oldest first. `records` are the thread's records no summary covers; `leaving` the ones its limits remove
 * before the execution reads the thread: these are summarised whatever the window, the pace and an unfinished turn say.
 */
export function dueOf(
  compaction: Pick<CompactionInUse, "window" | "turnsBetweenCompactions">,
  records: readonly Turn[],
  leaving: readonly Turn[],
): readonly Turn[] {
  const finished = records.filter(isTurn);
  const window = compaction.window === TurnLimit.All ? finished.length : compaction.window;
  const lastLeaving = leaving.findLast(isTurn);
  const forced = lastLeaving === undefined ? 0 : finished.indexOf(lastLeaving) + 1;
  const older = finished.slice(0, Math.max(0, finished.length - window, forced));
  if (forced > 0) return older;
  // coverage is a position: a summary past an unfinished turn would cover what that turn has yet to answer
  const live = records.findIndex(isLive);
  const free = live === -1 ? older : older.slice(0, records.slice(0, live).filter(isTurn).length);
  const due = older.length - free.length >= MOST_TURNS_HELD ? older : free;
  return due.length < compaction.turnsBetweenCompactions ? [] : due;
}

const bytesOf = (summaries: readonly Summary[]): number =>
  summaries.reduce((sum, summary) => sum + storedSummaryBytes(summary), 0);

/** The records of `uncovered` the thread's limits remove next, beside the summaries its readers see now; none when all are kept. */
async function leavingOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  plan: MemoryPlan,
  run: Pick<CompactionRun, "tenantId" | "threadId">,
  uncovered: readonly Turn[],
): Promise<readonly Turn[]> {
  const limits = keptHistoryOf(deps.memories);
  if (limits === undefined) return [];
  const { tenantId, threadId } = run;
  const summaries = await Promise.all(
    plan.compactions.map(({ name, summaryQueueLength }) =>
      deps.turns.latestSummaries(tenantId, threadId, name, summaryQueueLength),
    ),
  );
  const rows = uncovered
    .map((turn) => ({
      turn,
      status: turn.status,
      isReadable: isTurn(turn),
      bytes: storedTurnBytes(turn),
    }))
    .reverse();
  return turnsPastLimits(rows, limits, bytesOf(summaries.flat())).map(({ turn }) => turn);
}

/** What `compaction` summarises before the execution reads its thread. */
export async function turnsDue<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  plan: MemoryPlan,
  compaction: CompactionInUse,
  run: Pick<CompactionRun, "tenantId" | "threadId">,
): Promise<readonly Turn[]> {
  // a window of every turn beside no limit: nothing is ever due
  if (compaction.window === TurnLimit.All && keptHistoryOf(deps.memories) === undefined) return [];
  const uncovered = await deps.turns.uncovered(run.tenantId, run.threadId, compaction.name);
  return dueOf(compaction, uncovered, await leavingOf(deps, plan, run, uncovered));
}
