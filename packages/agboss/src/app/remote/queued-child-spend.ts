import type { UsageRecord } from "../../finops/usage.js";
import type { ExecutionGraph } from "../../flow/runtime/build.js";
import { asRootRun } from "../../flow/runtime/child-thread.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { pausedLoopsOf, pausedUsageOf } from "../../run/paused.js";
import { livePauseOf, openPausesOf } from "../../run/waiting-pauses.js";
import type { AppDeps } from "../app-deps.js";

/** Spend already in the ledger when a paused child is continued (`pausedLoopsOf` + reply calls). */
export async function resumedSpendOf(
  graph: ExecutionGraph,
  rootDeps: Pick<AppDeps, "pause">,
  row: QueuedChildExecution,
  thread: string,
  flowUsage: readonly UsageRecord[],
  resume: Readonly<Record<string, string>>,
): Promise<readonly UsageRecord[]> {
  const pause = rootDeps.pause;
  if (pause === undefined) return flowUsage;
  const tree = { tenantId: row.tenantId, runId: row.rootExecutionId };
  const records = await pause.pauses.findAllByTenantIdAndRootExecutionId(
    row.tenantId,
    row.rootExecutionId,
  );
  // the map names a pause as its interrupt carries it: a reassigned one's answer is its live pause's (#946)
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  const answering = new Set(
    // Stryker disable next-line ArrayDeclaration: equivalent: a stand-in string matches no real pauseId in openPausesOf or records.filter
    Object.values(resume).flatMap((pauseId) => livePauseOf(byId, pauseId)?.pauseId ?? []),
  );
  const isOpen = await openPausesOf(pause.pauses, tree, { answering });
  const loops = await asRootRun(() =>
    pausedLoopsOf(graph, pause.checkpointer, { runId: thread, tenantId: row.tenantId }, isOpen),
  );
  const replies = records
    .filter((item) => answering.has(item.pauseId))
    .flatMap((item) => item.answer?.usage ?? []);
  return [...pausedUsageOf(flowUsage, loops), ...replies];
}
