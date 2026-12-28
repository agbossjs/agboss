import { isCutByCancel } from "../../app/cancel-cut.js";
import { errorOfClass } from "../../app/handed-over-error.js";
import { keptForNext } from "../../app/kept-for-next.js";
import { codeOfErrorClass } from "../../core/error-record.js";
import { OutboundCallError } from "../../core/error-families/effect-errors.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import { undoOf } from "../analyse/compensation.js";
import type { UnknownCall } from "../context/frame-hold.js";
import { rootFactsOf, type ExecutionFacts, type FrameSpec } from "../context/frame.js";
import { forgetUnknownCalls } from "../context/step-hold.js";
import { keepUnknownEffects } from "./compensation/unknown-effects.js";
import type { NodeExits } from "./graph-model.js";
import { CallOutcomeUnknownError } from "./hold-errors.js";

/** A step that ended with calls of unknown outcome (#1843): who decides on it, and what the held tree lists. */

/** The tree of an execution, as its keys are kept. */
const treeOfExecution = (execution: ExecutionFacts): ExecutionTree => ({
  tenantId: execution.tenant.tenantId,
  rootExecutionId: rootFactsOf(execution).executionId,
});

const unknownIn = (error: unknown): CallOutcomeUnknownError | undefined =>
  errorOfClass(error, CallOutcomeUnknownError);

/**
 * The step's failure when its author decides on a call of unknown outcome: a route for `OutboundCallError.Unreconciled`
 * itself — never one for a class above it or for any error. `undefined`: the step is held.
 */
export function routedUnknownOf(
  exits: Pick<NodeExits, "errors"> & { readonly skip?: readonly string[] | undefined },
  error: unknown,
): Error | undefined {
  const held = unknownIn(error);
  if (held === undefined) return undefined;
  const { code } = OutboundCallError.Unreconciled;
  const isRouted =
    exits.skip?.includes(code) === true ||
    exits.errors.some((edge) => edge.error !== undefined && codeOfErrorClass(edge.error) === code);
  if (!isRouted) return undefined;
  // the step this one runs in, when there is one, goes on with the route's answer
  forgetUnknownCalls(held.calls.map(({ identity }) => identity));
  return held.calls[0]?.error;
}

/** Where a visit's calls are kept: the tree's keys, and the log. */
interface CallsKeptAt {
  readonly trees?: ExecutionTreeRepository | undefined;
  readonly log?: FrameworkLog | undefined;
}

/** Keeps the calls `error` holds the tree for with the tree's keys, so that the held execution names each and how to settle it. */
export async function keptUnknownCalls(
  parts: CallsKeptAt | undefined,
  tree: ExecutionTree,
  error: unknown,
): Promise<void> {
  await keptCalls(parts, tree, unknownIn(error)?.calls ?? []);
}

/** The same as the hold for them is raised: a hold that cannot name its calls is not raised, and the tree is taken again. */
export async function listedUnknownCalls(
  trees: ExecutionTreeRepository,
  tree: ExecutionTree,
  error: unknown,
): Promise<void> {
  for (const call of unknownIn(error)?.calls ?? []) await listed(trees, tree, call);
}

/** The same for a step that failed in `frame`. */
export async function keptUnknownCallsOf(
  parts: CallsKeptAt | undefined,
  frame: Pick<FrameSpec, "execution">,
  error: unknown,
): Promise<void> {
  if (unknownIn(error) !== undefined)
    await keptUnknownCalls(parts, treeOfExecution(frame.execution), error);
}

/** The tree key that marks an undoable step whose execution was cut off by a cancel before it returned. */
export const cutOffByCancelKey = (stepKey: string): string =>
  `@agboss/cut-off-by-cancel/${stepKey}`;

/**
 * A step's `work` in `frame`, whose calls of unknown outcome (and whose own cut-off mark, when undoable) are kept with the
 * tree's keys when a cancel cut the step off: it ends with the cancel, not with them, and the end of the tree must know of
 * those an undo depends on.
 */
export async function withCallsCutOff<TResult>(
  parts: CallsKeptAt | undefined,
  frame: FrameSpec,
  work: () => Promise<TResult>,
): Promise<TResult> {
  let isReturned = false;
  try {
    const result = await work();
    isReturned = true;
    return result;
  } finally {
    if (isCutByCancel(frame.whole ?? frame.execution.signal)) {
      const tree = treeOfExecution(frame.execution);
      await keptCalls(parts, tree, [...(frame.hold?.unknown?.values() ?? [])]);
      const { step } = frame;
      if (
        !isReturned &&
        step.compensates === undefined &&
        undoOf(step.component.type) !== undefined
      )
        await markCutOffStep(parts, tree, step.idempotencyKey);
    }
  }
}

async function markCutOffStep(
  parts: CallsKeptAt | undefined,
  tree: ExecutionTree,
  stepKey: string,
): Promise<void> {
  const trees = parts?.trees;
  if (trees === undefined) return;
  await keptForNext(
    // Stryker disable next-line OptionalChaining: equivalent: line 124 returns early whenever parts?.trees is undefined
    { runId: tree.rootExecutionId, tenantId: tree.tenantId, log: parts?.log },
    `the cut-off mark of step ${stepKey}`,
    () => trees.saveIfAbsentInTree(tree, cutOffByCancelKey(stepKey), true),
  );
}

const keptOf = (
  { name, callId, undoOf, executionId, isAskable }: UnknownCall,
  { rootExecutionId }: ExecutionTree,
) => ({ name, callId, executionId: executionId ?? rootExecutionId, undoOf, isAskable });

async function listed(
  trees: ExecutionTreeRepository,
  tree: ExecutionTree,
  call: UnknownCall,
): Promise<void> {
  const kept = keptOf(call, tree);
  await keepUnknownEffects({ trees, tree }, kept.executionId, [kept]);
}

async function keptCalls(
  parts: CallsKeptAt | undefined,
  tree: ExecutionTree,
  calls: readonly UnknownCall[],
): Promise<void> {
  const trees = parts?.trees;
  if (trees === undefined) return;
  for (const call of calls)
    try {
      await listed(trees, tree, call);
    } catch (failure) {
      // never a failure of the step: it is written again as the hold is raised, or before the cancelled tree ends
      const { executionId, name, callId } = keptOf(call, tree);
      parts?.log?.warn(
        "hold.call-not-listed",
        `call ${name} (${callId}) of unknown outcome could not be listed yet: ${String(failure)}. It is written again before its execution is held or ends`,
        { executionId, tenantId: tree.tenantId },
      );
    }
}
