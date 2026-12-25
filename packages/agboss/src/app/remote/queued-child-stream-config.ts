import type { PiiRuntime } from "../../pii/runtime.js";
import type { HeldExecutionLease } from "../execution-leases.js";
import type { RunContext } from "../../core/run-context.js";
import type { RemoteChildRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { GraphDeps } from "../../graph/deps.js";
import { ROOT_EXECUTION_ID_KEY } from "../../infrastructure/checkpoint-threads.js";
import { streamConfig } from "../../run/stream-config.js";
import { queuedChildMetadataOf } from "../../tracing/workflow-chain.js";
import type { AppDeps } from "../app-deps.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { NO_OBSERVABILITY_MASK } from "../../pii/observability-mask.js";
import { RunStream } from "../../run/stream/run-stream.js";
import { COMPENSATION_TIMEOUT } from "../../flow/compensation.js";
import { keepUnknownEffects } from "../../flow/runtime/compensation/unknown-effects.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { SharedCleanupBound } from "../../flow/runtime/interrupt-wait.js";
import { PassWait } from "../../run/pass-wait.js";
import type { QueuedChildParts } from "./queued-child-failure.js";

/**
 * Where a queued child runs: the worker's signal and lease, its own workflow's PII runtime — its
 * mask (#505) and the key of a business key's handle (#508).
 */
export interface ChildRunSite {
  readonly signal: AbortSignal;
  readonly executionSignal?: AbortSignal | undefined;
  readonly lease: HeldExecutionLease;
  readonly pii: Pick<PiiRuntime, "observability" | "fieldKey"> | undefined;
  /** The application's idempotency keys (#825): its steps' fingerprints. */
  readonly fingerprintKeys: GraphDeps<string>["fingerprintKeys"];
}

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
    contexts: initial.contexts,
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
      run: context,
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

/**
 * The stream of a child on another instance: its text is recorded in its tree's stream like its parent's (#1613), the tree's root,
 * not its own id; nothing when the application records no stream.
 */
export function childStreamOf(
  { log, streamRecording }: Pick<AppDeps, "log" | "streamRecording">,
  run: RemoteChildRun,
  row: Pick<QueuedChildExecution, "tenantId" | "rootExecutionId" | "rootWorkflow">,
  mask: PiiRuntime["observability"] | undefined,
): Pick<RunContext, "stream"> {
  if (streamRecording === undefined) return {};
  const { tenantId, rootExecutionId, rootWorkflow: workflow } = row;
  const tap = streamRecording.tapOf(
    { tenantId, rootExecutionId, threadId: run.threadId, workflow },
    mask ?? NO_OBSERVABILITY_MASK,
  );
  return { stream: new RunStream(() => undefined, log, {}, tap) };
}

/** Builds the `PassWait` guarding a queued child's pass and recording unstored writes. */
export function passWaitOfChild(
  p: QueuedChildParts,
  r: QueuedChildExecution,
  d: AppDeps,
  l: HeldExecutionLease,
  cleanupBound?: SharedCleanupBound,
): PassWait {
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
}
