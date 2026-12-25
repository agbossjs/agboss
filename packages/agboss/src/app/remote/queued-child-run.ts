import type { HeldExecutionLease } from "../execution-leases.js";
import type { AppDeps } from "../app-deps.js";
import { leasedDeps, leasedGraphDeps } from "../tree-ends.js";
import type { RunContext } from "../../core/run-context.js";
import { Command } from "../../langchain-adapter/graph.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { ExecutionGraph } from "../../flow/runtime/build.js";
import { asRootRun, atLeafCheckpoint, isExecutionState } from "../../flow/runtime/child-thread.js";
import type { ExecutionStateType } from "../../flow/runtime/state.js";
import { answersOpen } from "../../flow/runtime/answered-interrupts.js";
import { decodedRun, type RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { GraphDeps } from "../../graph/deps.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { withPassWait, type PassWait } from "../../run/pass-wait.js";
import type { SharedCleanupBound } from "../../flow/runtime/interrupt-wait.js";
import { spendNotIn } from "../../finops/pass-spend.js";
import { executionScopeOf } from "../../flow/runtime/carried-scope.js";
import { markCarriedRecorded } from "../../flow/runtime/carried-spend.js";
import { QueuedChildError, thrownPassOf, type QueuedChildParts } from "./queued-child-failure.js";
import { hasGraphEnded } from "../../run/graph-end.js";
import { continuedExecutionBudgets } from "../../run/run-budgets.js";
import { runContextOf } from "./queued-child-context.js";
import { isHandedDownLeft } from "./handed-down-answers.js";
import { childStreamConfig, passWaitOfChild } from "./queued-child-stream-config.js";
import { executionGraphOf } from "../../flow/runtime/build.js";
import { budgetedPass, passOf, type StreamedPass } from "./queued-child-pass.js";
import { resumedSpendOf } from "./queued-child-spend.js";
import type { AnnouncedPass, ClaimedChild } from "./child-end-event.js";

/**
 * One queued child run on the instance that claimed it (#333 PR 2, PR 4): its workflow's graph
 * compiled as a root graph on its own thread — the same graph an in-process child runs — under the
 * worker's lease in `ExecutionLeaseRepository` (`(tenantId, childExecutionId)`). A fresh child
 * streams from `initial`; a paused child re-queued by `app.resume` continues with `Command({ resume })`;
 * a child whose previous worker crashed or stopped past `shutdownTimeout` (S7) continues from its
 * last checkpoint on `<parentThreadId>/child/<id>` with `stream(null)`. A hand-over (`isHandedOver`)
 * returns `undefined` so the queue row stays `Running` for per-child recovery.
 */

/** Decides whether a started queued child rests, resumes with answers, or recovers from its last checkpoint. */
async function resumedOrRecovered(
  reading: ExecutionGraph,
  rootDeps: AppDeps,
  row: QueuedChildExecution,
  run: RemoteChildRun,
  before: Awaited<ReturnType<ExecutionGraph["getState"]>>,
  flowValues: ExecutionStateType,
  config: RunnableConfig,
): Promise<{ readonly spent: readonly UsageRecord[]; readonly input: Command | null } | undefined> {
  const { resume } = run;
  const interrupts = before.tasks.flatMap((t) => t.interrupts).filter((i) => i.id !== undefined);
  const pauses = rootDeps.pause?.pauses;
  const isResuming =
    resume !== undefined && (await answersOpen(reading, config, interrupts, resume, pauses));
  if (interrupts.length > 0 && !isResuming) return undefined;
  if (resume === undefined) {
    const { executionId, tenantId } = row;
    const text = `execution ${executionId} is recovered: it continues from its last checkpoint`;
    rootDeps.log.warn("execution.recovered", text, { executionId, tenantId });
  }
  const spent = isResuming
    ? await resumedSpendOf(reading, rootDeps, row, run.thread, flowValues.usage, resume)
    : flowValues.usage;
  return { spent, input: isResuming ? new Command({ resume }) : null };
}

/** Streams the child's graph on its own thread; whether it rests at a pause. */
export async function streamed(
  childDeps: GraphDeps<string>,
  rootDeps: AppDeps,
  row: QueuedChildExecution,
  run: RemoteChildRun,
  context: RunContext,
  passWait?: PassWait,
): Promise<StreamedPass> {
  const { initial } = run;
  const config = withPassWait(childStreamConfig(childDeps, rootDeps, run, context), passWait);
  const site = { config, signal: context.signal };
  const reading = executionGraphOf(childDeps, {
    budgets: (await continuedExecutionBudgets(rootDeps, initial.budgets, initial.usage)).meter,
  });
  const at = await atLeafCheckpoint(reading.checkpointer, config);
  const before = await asRootRun(() => reading.getState(at));
  if (!isExecutionState(before.values)) {
    const start = { input: initial, spent: initial.usage };
    return budgetedPass(childDeps, rootDeps, row, run, site, start);
  }
  if (hasGraphEnded(before)) return passOf(before);
  const next = await resumedOrRecovered(reading, rootDeps, row, run, before, before.values, config);
  if (next === undefined) return { rests: true };
  const waiting = next.input === null ? undefined : spendNotIn(next.spent, before.values.usage);
  return budgetedPass(childDeps, rootDeps, row, run, site, {
    input: next.input,
    spent: next.spent,
    waiting,
  });
}

async function finishChildParts(
  rootDeps: AppDeps,
  row: QueuedChildExecution,
  threadId: string,
  lease: HeldExecutionLease,
  signal: AbortSignal,
): Promise<void> {
  const { endBegunChildParts } = await lazyLoad(import("../compensation/begun-parts.js"));
  await endBegunChildParts(rootDeps, row, threadId, lease, signal);
}

export async function runQueuedChild(
  parts: QueuedChildParts,
  row: QueuedChildExecution,
  lease: HeldExecutionLease,
  signal: AbortSignal,
  executionSignal?: AbortSignal,
  cleanupBound?: SharedCleanupBound,
): Promise<AnnouncedPass | undefined> {
  let claimed: ClaimedChild | undefined;
  let context: RunContext | undefined;
  let rootDeps: AppDeps | undefined;
  try {
    const root = parts.registry.rootOf(row.rootWorkflow);
    const rawChildDeps = parts.registry.depsOf(row.workflow);
    if (root === undefined || rawChildDeps === undefined)
      throw new QueuedChildError(
        `${row.workflow} (of ${row.rootWorkflow}) is not a workflow of this application`,
      );
    rootDeps = leasedDeps(root.deps, lease);
    const run = await decodedRun(parts.serde, row.run);
    // an answer this build cannot use, here or below (#1614): nothing runs, the child rests as it was and its parent sees the answer untaken
    if (await isHandedDownLeft(root.answerFit, row, run))
      return { end: { status: ExecutionRecordStatus.Paused } };
    // under its chain's policies, by the names its launch carries (#1150): an unknown one throws
    const chained = parts.registry.chainedDepsOf(rawChildDeps, run.piiPolicies);
    const childDeps = leasedGraphDeps(chained, lease);
    claimed = { deps: childDeps, row, run };
    // its steps store what they store masked by the child's chain of policies (#505, #1150)
    const site = {
      signal,
      ...(executionSignal === undefined ? {} : { executionSignal }),
      lease,
      pii: chained.pii,
      fingerprintKeys: chained.fingerprintKeys,
    };
    context = runContextOf(run, row, parts.registry, rootDeps, site);
    await finishChildParts(rootDeps, row, run.threadId, lease, signal);
    const { rests, last } = await streamed(
      childDeps,
      rootDeps,
      row,
      run,
      context,
      passWaitOfChild(parts, row, rootDeps, lease, cleanupBound),
    );
    if (rests) return { end: { status: ExecutionRecordStatus.Paused } };
    const finished = last === undefined ? undefined : { ...claimed, last };
    return { end: { status: ExecutionRecordStatus.Answered }, finished };
  } catch (error) {
    // the child's row and its state are what its parent reads: nothing of it stays on the error
    markCarriedRecorded(error, executionScopeOf(row.executionId));
    return thrownPassOf(parts, { row, error, signal, lease, claimed, rootDeps, context });
  }
}
