import { runIdOf, type RunContext } from "../../core/run-context.js";
import {
  contextsOutsideExecution,
  tenantOfExecution,
} from "../../flow/context/runtime-contexts.js";
import { parentOfRecord, type RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { NO_OBSERVABILITY_MASK } from "../../pii/observability-mask.js";
import { piiKeysOf } from "../../run/stream-config.js";
import { RunStream } from "../../run/stream/run-stream.js";
import { claimedPassTraceOf, emitterOf } from "../../tracing/queued-child-link.js";
import type { AppDeps } from "../app-deps.js";
import type { ChildRegistry } from "./child-registry.js";
import type { ChildRunSite } from "./queued-child-stream-config.js";

/** Rebuilds a queued child's `RunContext` (parents, lease, PII keys, trace, stream) on the worker. */
export function runContextOf(
  run: RemoteChildRun,
  row: QueuedChildExecution,
  registry: ChildRegistry,
  deps: AppDeps,
  { signal, executionSignal, lease, pii, fingerprintKeys }: ChildRunSite,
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
    ...(executionSignal === undefined ? {} : { executionSignal }),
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
