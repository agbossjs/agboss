import { isGraphInterrupt } from "../../../langchain-adapter/graph.js";
import { handedOverOf } from "../../../app/handed-over.js";
import { holdErrorOf } from "../../../app/hold-reason.js";
import { lazyLoad } from "../../../infrastructure/clock.js";
import { rootFactsOf, type FrameSpec } from "../../context/frame.js";
import type { RuntimeNode } from "../graph-model.js";
import { risenFromStep } from "../visit-failure.js";
import { isUndoableNode } from "./held-entries.js";
import type { CompensationParts } from "./registry.js";
import { placeOf, stepTextOf } from "./step-place.js";

/** A step that failed, in the frame it ran in. */
export interface FailedStepSite {
  readonly node: Pick<RuntimeNode, "id" | "declaration">;
  readonly frame: FrameSpec;
  readonly parts: CompensationParts | undefined;
  readonly signal: AbortSignal | undefined;
  /** The branch of a launch it is; absent: a visit. */
  readonly branch?: { readonly launchId: string; readonly index: number } | undefined;
}

/** Whether the step failed: not stopped, paused or handed over. */
const isFailure = (error: unknown, signal: AbortSignal | undefined): boolean =>
  !isGraphInterrupt(error) && signal?.aborted !== true && handedOverOf(error, signal) === undefined;

const callsStoreOf = (parts: CompensationParts) => {
  const { outboundCalls, effects } = parts;
  const byKey = effects?.outboundCalls;
  if (outboundCalls === undefined || byKey === undefined) return outboundCalls;
  return {
    findAllByTenantIdAndRootExecutionId:
      outboundCalls.findAllByTenantIdAndRootExecutionId.bind(outboundCalls),
    findByKey: byKey.findByKey.bind(byKey),
  };
};

/**
 * The hold a failed step calls for before anything takes its failure (#1850): an earlier run of it was cut off with its
 * instance, and nobody can tell whether it took effect (`app/compensation/step-loss.ts`). Only of an action with an undo, and
 * only under a lease, the root's or a queued child's: a child holds its tree before its own side path runs, as the root does.
 */
export async function lossBehind(
  { node, frame, parts, signal, branch }: FailedStepSite,
  error: unknown,
): Promise<Error | undefined> {
  const { execution, step } = frame;
  const holderId = execution.lease?.leaseExecutionId;
  if (parts?.trees === undefined || !isUndoableNode(node) || holderId === undefined)
    return undefined;
  if (!isFailure(error, signal)) return undefined;
  const { unsettledLossOf } = await lazyLoad(import("../../../app/compensation/step-loss.js"));
  const { nodeId, visitNumber } = step;
  const { executionId, tenant } = execution;
  const at: readonly [string, number] =
    branch === undefined ? [node.id, visitNumber] : [branch.launchId, branch.index];
  return unsettledLossOf(
    {
      trees: parts.trees,
      outboundCalls: callsStoreOf(parts),
      fencedEffects: parts.effects?.fencedEffects,
    },
    {
      tree: {
        tenantId: tenant.tenantId,
        rootExecutionId: rootFactsOf(execution).executionId,
      },
      holderId,
      place: placeOf(executionId, at),
      effect: { name: step.component.name, executionId, step: stepTextOf(nodeId, visitNumber) },
      at: { nodeId, visitNumber },
      error,
    },
  );
}

/** A step whose error is a hold, or calls for one, ends its pass held: no `.onError`, no retry, no failure record (#1458). */
export async function passThroughHold(site: FailedStepSite, error: unknown): Promise<void> {
  // the runtime did not run the step
  if (holdErrorOf(error) !== undefined) throw risenFromStep(site.frame, error, error);
  const loss = await lossBehind(site, error);
  if (loss !== undefined) throw risenFromStep(site.frame, error, loss);
}
