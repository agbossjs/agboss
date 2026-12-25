import { stepTextOf } from "../../flow/runtime/compensation/step-place.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type {
  OutboundCallRecord,
  OutboundCallRepository,
} from "../../infrastructure/outbound-call.repository.js";
import type { EffectUnderWay } from "../remote/effects-under-way.js";

/** Which steps of a lost run had recorded a call of `OutboundCalls` (#1850): how that call ended says what the run did. */

/** Where the calls are read. */
export interface CallsTold {
  readonly outboundCalls?:
    Pick<OutboundCallRepository, "findAllByTenantIdAndRootExecutionId"> | undefined;
}

/** Whether a step's own calls are what a call was recorded for: its execution, node and visit. */
export const isCallOf = (
  { executionId, step }: OutboundCallRecord,
  executing: string | undefined,
  stepText: string | undefined,
): boolean => executionId === executing && stepTextOf(step.nodeId, step.visitNumber) === stepText;

/**
 * What a lost run had under way, each step marked that had recorded a call by then (#1850). Read by the take after the loss,
 * before the step runs again: a call that is there is the lost run's. Without an answer of the store none is marked.
 */
export async function withCallsTold(
  { outboundCalls }: CallsTold,
  { tenantId, rootExecutionId }: ExecutionTree,
  underWay: readonly EffectUnderWay[],
): Promise<readonly EffectUnderWay[]> {
  if (outboundCalls === undefined || underWay.length === 0) return underWay;
  const calls = await outboundCalls
    .findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId)
    .catch(() => []);
  return underWay.map((lost) => {
    const { executionId, step } = lost.effect;
    return calls.some((call) => isCallOf(call, executionId, step))
      ? { ...lost, hasCalled: true as const }
      : lost;
  });
}
