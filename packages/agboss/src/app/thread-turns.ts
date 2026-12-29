import { currentShadowRun } from "../experiments/shadow-run.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record-contract.js";
import type { Turn } from "../turns/index.js";

/** The turns of a production thread as a dry run may see them (#1620, #1665). */

/** Far above any thread's length: "all the turns of a thread" for a count. */
export const ALL_TURNS = 1_000_000;

export const byTime = (left: Pick<Turn, "createdAt">, right: Pick<Turn, "createdAt">): number =>
  left.createdAt.localeCompare(right.createdAt);

/** Turns of production then of the overlay, oldest first, the last `limit`. */
export const lastOf = (production: readonly Turn[], own: readonly Turn[], limit: number): Turn[] =>
  [...production, ...own].sort(byTime).slice(-limit);

/**
 * Production's turns as the run may see them: a shadow (#1665) mirrors a live execution of the same thread, whose turn — and every
 * later one — would show it the answer it is to be compared with.
 */
export const seenOf = (turns: readonly Turn[]): Turn[] => {
  const source = currentShadowRun()?.sourceExecutionId;
  const at = source === undefined ? -1 : turns.findIndex((turn) => turn.runId === source);
  return at === -1 ? [...turns] : turns.slice(0, at);
};

/** The last turns of production the run may see: a shadow's are found from the whole thread, whatever came after its source. */
export async function lastSeen(
  production: Pick<ExecutionRecordRepository, "lastTurns">,
  tenantId: string,
  threadId: string,
  limit: number,
): Promise<Turn[]> {
  const read = currentShadowRun()?.sourceExecutionId === undefined ? limit : ALL_TURNS;
  return seenOf(await production.lastTurns(tenantId, threadId, read)).slice(-limit);
}
