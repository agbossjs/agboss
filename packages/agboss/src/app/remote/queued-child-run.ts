import { Command } from "../../langchain-adapter/graph.js";
import type { HeldExecutionLease } from "../execution-leases.js";
import type { AppDeps } from "../app-deps.js";
import { leasedDeps, leasedGraphDeps } from "../tree-ends.js";
import type { RunContext } from "../../core/run-context.js";
import { answersOpen } from "../../flow/runtime/answered-interrupts.js";
import { executionGraphOf, type ExecutionGraph } from "../../flow/runtime/build.js";
import {
  WRITTEN_MODES,
  asRootRun,
  atLeafCheckpoint,
  checkpointAt,
  isExecutionState,
  valuesWritten,
} from "../../flow/runtime/child-thread.js";
import { decodedRun, type RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { GraphDeps } from "../../graph/deps.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { COMPENSATION_TIMEOUT } from "../../flow/compensation.js";
import { keepUnknownEffects } from "../../flow/runtime/compensation/unknown-effects.js";
import { systemClock } from "../../infrastructure/clock.js";
import { drainRun } from "../../run/execute.js";
import { PassWait, settledAfterGraph, withPassWait } from "../../run/pass-wait.js";
import type { SharedCleanupBound } from "../../flow/runtime/interrupt-wait.js";
import { executionScopeOf } from "../../flow/runtime/carried-scope.js";
import { markCarriedRecorded } from "../../flow/runtime/carried-spend.js";
import { QueuedChildError, thrownPassOf, type QueuedChildParts } from "./queued-child-failure.js";
import { hasGraphEnded } from "../../run/graph-end.js";
import { continuedExecutionBudgets, recorder } from "../../run/run-budgets.js";
import { runContextOf } from "./queued-child-context.js";
import { isHandedDownLeft } from "./handed-down-answers.js";
import { childStreamConfig } from "./queued-child-stream-config.js";
import { resumedSpendOf } from "./queued-child-spend.js";
import type { AnnouncedPass, ClaimedChild } from "./child-end-event.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "../../flow/runtime/state.js";

/**
 * One queued child run on the instance that claimed it (#333 PR 2, PR 4): its workflow's graph
 * compiled as a root graph on its own thread — the same graph an in-process child runs — under the
 * worker's lease in `ExecutionLeaseRepository` (`(tenantId, childExecutionId)`). A fresh child
 * streams from `initial`; a paused child re-queued by `app.resume` continues with `Command({ resume })`;
 * a child whose previous worker crashed or stopped past `shutdownTimeout` (S7) continues from its
 * last checkpoint on `<parentThreadId>/child/<id>` with `stream(null)`. A hand-over (`isHandedOver`)
 * returns `undefined` so the queue row stays `Running` for per-child recovery.
 */

/** How a pass left the child: resting at a pause, or ended with its last state. */
interface StreamedPass {
  readonly rests: boolean;
  readonly last?: ExecutionStateType | undefined;
}

const passOf = (snapshot: Awaited<ReturnType<ExecutionGraph["getState"]>>): StreamedPass => ({
  rests: !hasGraphEnded(snapshot),
  last: isExecutionState(snapshot.values) ? snapshot.values : undefined,
});

/**
 * One run of the child's graph from `input`, drained: how it left the child, read at the checkpoint
 * it wrote last — never the thread's greatest id (#661, `child-thread.ts`).
 */
async function passRunOf(
  graph: ExecutionGraph,
  config: Parameters<typeof checkpointAt>[0],
  input: ExecutionStateUpdate | Command | null,
  drain: (states: AsyncIterable<ExecutionStateType>) => Promise<unknown>,
): Promise<StreamedPass> {
  const written: { id?: string } = {};
  await asRootRun(() =>
    settledAfterGraph(config, async () => {
      const chunks = await graph.stream(input, { ...config, streamMode: WRITTEN_MODES });
      await drain(valuesWritten(chunks, written));
    }),
  );
  return passOf(await asRootRun(() => graph.getState(checkpointAt(config, written))));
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
  const { initial, resume } = run;
  const config = withPassWait(childStreamConfig(childDeps, rootDeps, run, context), passWait);
  const reading = executionGraphOf(childDeps, {
    budgets: (await continuedExecutionBudgets(rootDeps, initial.budgets, initial.usage)).meter,
  });
  // a re-entered child as an earlier pass left it: its thread's leaf (#661)
  const at = await atLeafCheckpoint(reading.checkpointer, config);
  const before = await asRootRun(() => reading.getState(at));
  if (!isExecutionState(before.values)) {
    const budgets = await continuedExecutionBudgets(rootDeps, initial.budgets, initial.usage);
    const graph = executionGraphOf(childDeps, { budgets: budgets.meter });
    // Stryker disable next-line ArrayDeclaration: equivalent: the recorder only pushes into the list, and nothing here reads it
    const record = recorder(budgets.meter, []);
    return passRunOf(graph, config, initial, (states) =>
      drainRun(states, record, initial.usage, row.executionId),
    );
  }
  if (hasGraphEnded(before)) return passOf(before);
  const interrupts = before.tasks
    .flatMap((task) => task.interrupts)
    .filter((each) => each.id !== undefined);
  const pauses = rootDeps.pause?.pauses;
  const isResuming =
    resume !== undefined && (await answersOpen(reading, config, interrupts, resume, pauses));
  if (interrupts.length > 0 && !isResuming) return { rests: true };
  if (resume === undefined) {
    const { executionId, tenantId } = row;
    const text = `execution ${executionId} is recovered: it continues from its last checkpoint`;
    rootDeps.log.warn("execution.recovered", text, { executionId, tenantId });
  }
  const spent = isResuming
    ? await resumedSpendOf(reading, rootDeps, row, run.thread, before.values.usage, resume)
    : before.values.usage;
  const budgets = await continuedExecutionBudgets(rootDeps, initial.budgets, spent);
  const graph = executionGraphOf(childDeps, { budgets: budgets.meter });
  // Stryker disable next-line ArrayDeclaration: equivalent: the recorder only pushes into the list, and nothing here reads it
  const record = recorder(budgets.meter, []);
  const input = isResuming ? new Command({ resume }) : null;
  return passRunOf(graph, config, input, (states) =>
    drainRun(states, record, spent, row.executionId),
  );
}

const passWaitOfChild = (
  p: QueuedChildParts,
  r: QueuedChildExecution,
  d: AppDeps,
  l: HeldExecutionLease,
  cleanupBound?: SharedCleanupBound,
) => {
  const tree = { tenantId: r.tenantId, rootExecutionId: r.rootExecutionId };
  const trees = d.compensation?.trees;
  const onUnstored =
    trees === undefined
      ? undefined
      : (e: Parameters<typeof keepUnknownEffects>[2]) =>
          keepUnknownEffects({ trees, tree }, r.executionId, e).then(() => undefined);
  return new PassWait({
    tree,
    executionId: r.executionId,
    scopeKey: l.scopeKey,
    stepEntries: d.stepEntries,
    lease: l,
    clock: d.clock ?? systemClock,
    timeout: d.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    cleanupBound,
    interruption: p.interruption,
    log: d.log,
    onUnstored,
  });
};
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
