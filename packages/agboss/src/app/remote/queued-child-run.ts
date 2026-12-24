import { Command } from "../../langchain-adapter/graph.js";
import type { ExecutionLeases, HeldExecutionLease } from "../execution-leases.js";
import { leasedDeps, leasedGraphDeps } from "../tree-ends.js";
import { runIdOf, type RunContext } from "../../core/run-context.js";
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
import { decodedRun, parentOfRecord } from "../../flow/runtime/remote/remote-child-run.js";
import type { RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import {
  contextsOutsideExecution,
  tenantOfExecution,
} from "../../flow/context/runtime-contexts.js";
import type { GraphDeps } from "../../graph/deps.js";
import type { PiiRuntime } from "../../pii/runtime.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { drainRun } from "../../run/execute.js";
import { executionScopeOf } from "../../flow/runtime/carried-scope.js";
import { markCarriedRecorded } from "../../flow/runtime/carried-spend.js";
import { failedPassOf, heldChildTree, QueuedChildError } from "./queued-child-failure.js";
import { hasGraphEnded } from "../../run/graph-end.js";
import { continuedExecutionBudgets, recorder } from "../../run/run-budgets.js";
import { piiKeysOf } from "../../run/stream-config.js";
import { RunStream } from "../../run/stream/run-stream.js";
import { NO_OBSERVABILITY_MASK } from "../../pii/observability-mask.js";
import type { AppDeps } from "../app-deps.js";
import { claimedPassTraceOf, emitterOf } from "../../tracing/queued-child-link.js";
import { childStreamConfig } from "./queued-child-stream-config.js";
import type { ChildRegistry } from "./child-registry.js";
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

/**
 * Where a queued child runs: the worker's signal and lease, its own workflow's PII runtime — its
 * mask (#505) and the key of a business key's handle (#508).
 */
interface ChildRunSite {
  readonly signal: AbortSignal;
  readonly lease: HeldExecutionLease;
  readonly pii: Pick<PiiRuntime, "observability" | "fieldKey"> | undefined;
  /** The application's idempotency keys (#825): its steps' fingerprints. */
  readonly fingerprintKeys: GraphDeps<string>["fingerprintKeys"];
}

/** The child's run context on this instance: its parents rebuilt, the worker's signal. */
function runContextOf(
  run: RemoteChildRun,
  row: QueuedChildExecution,
  registry: ChildRegistry,
  deps: AppDeps,
  { signal, lease, pii, fingerprintKeys }: ChildRunSite,
): RunContext {
  const contexts = deps.contexts ?? contextsOutsideExecution(deps.config);
  const values = run.initial.contexts;
  const parent = parentOfRecord(run.parent, {
    ...registry,
    tenant: tenantOfExecution(contexts, values.tenant),
    values: values.execution,
    signal,
  });
  return {
    runId: runIdOf(row.executionId),
    threadId: run.threadId,
    signal,
    tenantId: row.tenantId,
    input: run.input,
    ...(run.ownerId === undefined ? {} : { ownerId: run.ownerId }),
    // the child's own lease (#471): its steps fence with it, never its parent's
    lease,
    tree: { parent, itemIndex: run.initial.child.itemIndex },
    // what its steps store is masked by its chain's policies (#505, #1150)
    observability: pii?.observability,
    ...piiKeysOf(pii),
    fingerprintKeys,
    // the trace its steps carry: its launching step's, else derived from its tree (#1611)
    trace: claimedPassTraceOf(run, row, deps.clock),
    ...emitterOf(deps),
    // the text of a child on another instance is recorded in its tree's stream like its parent's (#1613): the tree's root, not its own id
    ...(deps.streamRecording === undefined
      ? {}
      : {
          stream: new RunStream(
            () => undefined,
            deps.log,
            {},
            deps.streamRecording.tapOf(
              {
                tenantId: row.tenantId,
                rootExecutionId: row.rootExecutionId,
                threadId: run.threadId,
                workflow: row.rootWorkflow,
              },
              pii?.observability ?? NO_OBSERVABILITY_MASK,
            ),
          ),
        }),
  };
}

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
  await asRootRun(async () => {
    const chunks = await graph.stream(input, { ...config, streamMode: WRITTEN_MODES });
    await drain(valuesWritten(chunks, written));
  });
  return passOf(await asRootRun(() => graph.getState(checkpointAt(config, written))));
}

/** Streams the child's graph on its own thread; whether it rests at a pause. */
export async function streamed(
  childDeps: GraphDeps<string>,
  rootDeps: AppDeps,
  row: QueuedChildExecution,
  run: RemoteChildRun,
  context: RunContext,
): Promise<StreamedPass> {
  const { initial, resume } = run;
  const config = childStreamConfig(childDeps, rootDeps, run, context);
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

/** What a claimed child's run needs from its instance. */
export interface QueuedChildParts {
  readonly registry: ChildRegistry;
  readonly serde: Parameters<typeof decodedRun>[0];
  /** Where a child's hold is raised on its tree (#1763). */
  readonly leases: ExecutionLeases;
}

/** Runs one claimed child pass under `lease`; `undefined` when handed over or its tree is held (row stays `Running`). */
export async function runQueuedChild(
  parts: QueuedChildParts,
  row: QueuedChildExecution,
  lease: HeldExecutionLease,
  signal: AbortSignal,
): Promise<AnnouncedPass | undefined> {
  let claimed: ClaimedChild | undefined;
  let context: RunContext | undefined;
  try {
    const root = parts.registry.rootOf(row.rootWorkflow);
    const rawChildDeps = parts.registry.depsOf(row.workflow);
    if (root === undefined || rawChildDeps === undefined)
      throw new QueuedChildError(
        `${row.workflow} (of ${row.rootWorkflow}) is not a workflow of this application`,
      );
    const rootDeps = leasedDeps(root.deps, lease);
    const run = await decodedRun(parts.serde, row.run);
    // under its chain's policies, by the names its launch carries (#1150): an unknown one throws
    const chained = parts.registry.chainedDepsOf(rawChildDeps, run.piiPolicies);
    const childDeps = leasedGraphDeps(chained, lease);
    claimed = { deps: childDeps, row, run };
    // its steps store what they store masked by the child's chain of policies (#505, #1150)
    const site = { signal, lease, pii: chained.pii, fingerprintKeys: chained.fingerprintKeys };
    context = runContextOf(run, row, parts.registry, rootDeps, site);
    const { rests, last } = await streamed(childDeps, rootDeps, row, run, context);
    if (rests) return { end: { status: ExecutionRecordStatus.Paused } };
    const finished = last === undefined ? undefined : { ...claimed, last };
    return { end: { status: ExecutionRecordStatus.Answered }, finished };
  } catch (error) {
    // the child's row and its state are what its parent reads: nothing of it stays on the error
    markCarriedRecorded(error, executionScopeOf(row.executionId));
    if (await heldChildTree(parts, lease, error, signal, claimed)) return undefined;
    return failedPassOf(error, signal, { claimed, context });
  }
}
