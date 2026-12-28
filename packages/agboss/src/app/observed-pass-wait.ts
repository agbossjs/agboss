import { COMPENSATION_TIMEOUT } from "../flow/compensation.js";
import { keepUnknownEffects } from "../flow/runtime/compensation/unknown-effects.js";
import type { SharedCleanupBound } from "../flow/runtime/interrupt-wait.js";
import { systemClock } from "../infrastructure/clock.js";
import { classifyLateWriteError, type AboveFenceResult } from "../run/late-write-flush.js";
import { PassWait } from "../run/pass-wait.js";
import { isFencedHolder } from "./fenced-holder.js";
import { InterruptMode } from "./interrupt-types.js";
import { treeOf } from "./tree-ends.js";
import type { HeldPass, TreeMoveParts, TreeState } from "./tree-move-types.js";

/**
 * N1/N2 (#1852): retakes the pass's own `HeldLease` above an `Immediate` pause fence in place.
 * No second lease object or saver chain is constructed — `target.saver` already wraps the pass's
 * `SettledSpendCheckpointSaver -> LeasedCheckpointSaver -> rawSaver`, all pointing at this lease.
 */
async function retakeAbovePauseFence(
  parts: TreeMoveParts,
  tree: ReturnType<typeof treeOf>,
  lease: HeldPass["lease"],
): Promise<AboveFenceResult> {
  if (lease.retakeAboveFence === undefined)
    // Stryker disable next-line ObjectLiteral: equivalent: retakeOrFail treats missing ok/reason as failed and failFinal maps undefined error to code Error
    return {
      ok: false,
      // Stryker disable next-line StringLiteral: equivalent: retakeOrFail treats any reason other than erased/taken-by-other as failed
      reason: "failed",
      // Stryker disable next-line StringLiteral: equivalent: failFinal only reads errorRecordOf(error).code ("Error"), never message
      error: new Error("pass lease does not support retakeAboveFence"),
    };
  try {
    const retaken = await lease.retakeAboveFence();
    if (!retaken) return { ok: false, reason: "taken-by-other" };
    if (await isFencedHolder(parts.leases, tree, lease.token, true))
      // Stryker disable next-line ObjectLiteral: equivalent: retakeOrFail treats missing ok/reason as failed and failFinal maps undefined error to code Error
      return {
        ok: false,
        // Stryker disable next-line StringLiteral: equivalent: retakeOrFail treats any reason other than erased/taken-by-other as failed
        reason: "failed",
        // Stryker disable next-line StringLiteral: equivalent: failFinal only reads errorRecordOf(error).code ("Error"), never message
        error: new Error("fresh lease token is still under pause fence"),
      };
    return { ok: true };
  } catch (error) {
    if (classifyLateWriteError(error) === "erased") return { ok: false, reason: "erased", error };
    // Stryker disable next-line StringLiteral: equivalent: retakeOrFail treats any reason other than erased/taken-by-other as failed
    return { ok: false, reason: "failed", error };
  }
}

const isPauseFencedNow = async (
  parts: TreeMoveParts,
  tree: ReturnType<typeof treeOf>,
  token: number | undefined,
): Promise<boolean> => {
  if (token === undefined) return false;
  const marks = await parts.leases.pauseOf(tree).catch(() => undefined);
  return (
    marks?.pause?.mode === InterruptMode.Immediate &&
    // Stryker disable next-line ConditionalExpression: equivalent: token <= undefined is always false
    marks.fencedThroughToken !== undefined &&
    token <= marks.fencedThroughToken
  );
};

export function passWaitOfRun(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldPass["lease"],
  cleanupBound?: SharedCleanupBound,
): PassWait {
  const tree = treeOf(state);
  const trees = parts.deps.compensation?.trees;
  return new PassWait({
    tree,
    scopeKey: lease.scopeKey,
    stepEntries: parts.deps.stepEntries,
    lease,
    clock: parts.deps.clock ?? systemClock,
    timeout: parts.deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    cleanupBound,
    interruption: () => parts.live.stopDeadline,
    log: parts.deps.log,
    leaveOnInterruption: false,
    onUnstored:
      trees === undefined
        ? undefined
        : async (effects) => {
            await keepUnknownEffects({ trees, tree }, tree.rootExecutionId, effects);
          },
    isPauseFenced: () => isPauseFencedNow(parts, tree, lease.token),
    retakeAboveFence: () => retakeAbovePauseFence(parts, tree, lease),
  });
}
