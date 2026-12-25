import { EffectOutcomeUnknownError } from "../../flow/runtime/hold-errors.js";
import { stepTextOf } from "../../flow/runtime/compensation/step-place.js";
import {
  areEffectsTold,
  keepUnknownEffects,
  unknownEffectsOf,
  type UnknownEffect,
} from "../../flow/runtime/compensation/unknown-effects.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../infrastructure/execution-tree.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallStep,
} from "../../infrastructure/outbound-call.repository.js";
import { lossAt, settleLoss } from "../remote/child-losses.js";
import { isCallOf, type CallsTold } from "./calls-told.js";

/**
 * A step whose instance was lost in it, run again, and failed (#1850), in a root's own process or in a queued child on its
 * worker: its error says how the second run ended, not the first. Unless the records say that the first one took no effect,
 * the tree is held before the failure is taken: a side path, or an end as `failed`, would leave a payment without a word. A
 * loss after the lift is one more: it holds the tree again.
 */

/** What the records are read from. */
export interface StepLossParts extends CallsTold {
  readonly trees: ExecutionTreeRepository;
}

/** The failed step. */
export interface FailedStep {
  readonly tree: ExecutionTree;
  /** The execution whose lease the step ran under: the root, or the queued child a worker runs. */
  readonly holderId: string;
  readonly place: string;
  readonly effect: UnknownEffect & { readonly executionId: string };
  readonly at: OutboundCallStep;
}

/**
 * Whether the calls of the step say that none took effect: it made them through `OutboundCalls`, and each ended `Failed`. A
 * call is recorded as failed only when the other system surely did not carry it out, and one left without an answer is never
 * sent again before `reconcile` said the same of it: so no attempt of a failed call took effect. A step without a call says
 * nothing, and neither does one whose call is pending or completed. Only for a lost run that had recorded its call
 * (`LossAt.isToldByCalls`): by a call of the second run alone, nothing is known of the first.
 */
async function isKnownUndone(
  { outboundCalls }: StepLossParts,
  { tree, effect, at }: FailedStep,
): Promise<boolean> {
  const calls = await outboundCalls?.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  const step = stepTextOf(at.nodeId, at.visitNumber);
  const own = (calls ?? []).filter((call) => isCallOf(call, effect.executionId, step));
  return own.length > 0 && own.every(({ status }) => status === OutboundCallStatus.Failed);
}

/** The hold a failed step calls for, for an earlier run of it nobody can tell the outcome of; none once an operator lifted it. */
export async function unsettledLossOf(
  parts: StepLossParts,
  step: FailedStep,
): Promise<EffectOutcomeUnknownError | undefined> {
  const { trees } = parts;
  const { tree, holderId, place, effect } = step;
  const loss = await lossAt(trees, tree, holderId, place);
  if (loss === undefined) return undefined;
  if (loss.isToldByCalls && (await isKnownUndone(parts, step))) {
    await settleLoss(trees, tree, place, loss.run);
    return undefined;
  }
  const at = { trees, tree };
  const isNew = await keepUnknownEffects(at, holderId, [{ ...effect, run: loss.run }]);
  const { effects, count } = await unknownEffectsOf(at);
  // found just now: a mark of another hold that is raised meanwhile is no lift of this one
  if (isNew) return new EffectOutcomeUnknownError(effects);
  return (await areEffectsTold(at, count)) ? undefined : new EffectOutcomeUnknownError(effects);
}
