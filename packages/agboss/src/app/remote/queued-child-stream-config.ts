import type { RunContext } from "../../core/run-context.js";
import type { RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { GraphDeps } from "../../graph/deps.js";
import { ROOT_EXECUTION_ID_KEY } from "../../infrastructure/checkpoint-threads.js";
import { streamConfig } from "../../run/stream-config.js";
import { queuedChildMetadataOf } from "../../tracing/workflow-chain.js";
import type { AppDeps } from "../app-deps.js";

/** Builds the LangGraph config for the child's own thread. */
export function childStreamConfig(
  childDeps: GraphDeps<string>,
  rootDeps: AppDeps,
  run: RemoteChildRun,
  context: RunContext,
): ReturnType<typeof streamConfig> {
  const { initial } = run;
  const identity = {
    threadId: context.threadId,
    tenantId: context.tenantId,
    runId: context.runId,
    input: context.input,
  };
  // the context given replaces the one this builds: its stream is the child's own, recorded under its root's tree, so the
  // base records nothing (a tap of the child's own id would be a tree of no thread, asked for its identity for nothing)
  const base = streamConfig({ ...rootDeps, streamRecording: undefined }, identity, {
    signal: context.signal,
    traceOrigin: context.trace?.origin,
  });
  return {
    ...base,
    runName: childDeps.config.name,
    configurable: {
      ...base.configurable,
      // its steps make spans on the application's tracing too (#1611)
      run: {
        ...(rootDeps.tracing?.emitter === undefined ? {} : { tracing: rootDeps.tracing.emitter }),
        ...context,
      },
      thread_id: run.thread,
      // its checkpoints belong to the root's tree (#1321d), not to a tree of its own id
      [ROOT_EXECUTION_ID_KEY]: initial.child.rootExecutionId,
    },
    metadata: {
      ...base.metadata,
      executionId: context.runId,
      parentExecutionId: initial.child.parentExecutionId,
      rootExecutionId: initial.child.rootExecutionId,
      // its spans are the child's, masked by its chain's policies (#1150), never the root's alone
      ...queuedChildMetadataOf(childDeps.config, run.parent),
    },
  };
}
