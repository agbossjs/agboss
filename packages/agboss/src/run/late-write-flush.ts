/**
 * Late-write error classification, retry, and fence-recovery policy for {@link PassWait} (#1852).
 *
 * Every error thrown while storing a late step's checkpoint write takes one explicit path:
 * - `"erased"` (`execution.erased`): tree was erased — nothing stored, no hold, no retry; log refusal.
 * - `"pause-fenced"` (`execution.paused.fenced`): `Immediate` pause fenced this holder's token —
 *   retake the pass's own `HeldLease` above the fence (N1) and retry through the same `target.saver`
 *   chain (N2); if another instance took it, hand over with `ExecutionLeaseLostError`.
 * - `"lease-lost"` (`execution.lease-lost*`): holder lost its lease — do not retry, keep registry
 *   entry, log refusal, rethrow so the pass hands over to the new holder.
 * - `"final"` (`IncompatibleLangGraphError`, `execution.stopped.fenced`,
 *   `execution.cancelled.fenced`, programming errors, or exhausted transient retries): never count
 *   as stored, keep registry entry, record unknown effect(s), throw `EffectOutcomeUnknownError`
 *   naming the step (or leave lease to expire on shutdown).
 * - `"transient"` (all other errors): retry while the lease is still held and not interrupted.
 */
import { errorRecordOf } from "../core/error-record.js";
import { EffectOutcomeUnknownError } from "../flow/runtime/hold-errors.js";
import type { UnknownEffect } from "../flow/runtime/compensation/unknown-effects.js";
import { waitOf, type Clock } from "../infrastructure/clock.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { storeLateWrites, type LateWriteTarget } from "../langchain-adapter/late-writes.js";
import {
  classifyLateWriteError,
  effectsOfTargets,
  LATE_WRITE_MAX_RETRIES,
  type AboveFenceResult,
  type LateWriteErrorKind,
} from "./late-write-errors.js";

export {
  classifyLateWriteError,
  effectsOfTargets,
  LATE_WRITE_MAX_RETRIES,
  type AboveFenceResult,
  type LateWriteErrorKind,
};

export interface FlushContext {
  readonly tree: ExecutionTree;
  readonly executionId?: string | undefined;
  readonly leaseSignal: AbortSignal | undefined;
  readonly interruption: () => AbortSignal | undefined;
  readonly clock: Clock;
  readonly log: FrameworkLog | undefined;
  readonly leaveToExpire: (cause: unknown) => void;
  readonly markUnstored: () => void;
  readonly onUnstored?: ((effects: readonly UnknownEffect[]) => Promise<void>) | undefined;
  readonly retakeAboveFence?: (() => Promise<AboveFenceResult>) | undefined;
  readonly isPauseFenced?: (() => Promise<boolean>) | undefined;
}

const warn = (ctx: FlushContext, code: string, message: string): void => {
  ctx.log?.warn(code, message, {
    executionId: ctx.tree.rootExecutionId,
    tenantId: ctx.tree.tenantId,
  });
};

async function failFinal(
  ctx: FlushContext,
  targets: readonly LateWriteTarget[],
  error: unknown,
): Promise<never> {
  ctx.markUnstored();
  const names = targets.map((t) => t.nodeName).join(", ");
  warn(
    ctx,
    "execution.late-write-failed",
    `late write of ${names} in execution ${ctx.tree.rootExecutionId} failed (${errorRecordOf(error).code}): keeping entry and holding execution`,
  );
  const effects = effectsOfTargets(ctx.tree, ctx.executionId, targets);
  await ctx.onUnstored?.(effects);
  const interruption = ctx.interruption();
  if (interruption?.aborted === true) ctx.leaveToExpire(interruption.reason);
  throw new EffectOutcomeUnknownError(effects);
}

function handleErased(
  ctx: FlushContext,
  targets: readonly LateWriteTarget[],
  error: unknown,
): void {
  const names = targets.map((t) => t.nodeName).join(", ");
  warn(
    ctx,
    "execution.late-write-refused",
    `late write of ${names} in execution ${ctx.tree.rootExecutionId} was refused because the tree is erased (${errorRecordOf(error).code}): nothing stored`,
  );
}

function refuseLost(ctx: FlushContext, nodeName: string): void {
  ctx.markUnstored();
  warn(
    ctx,
    "execution.late-write-refused",
    `late write of ${nodeName} in execution ${ctx.tree.rootExecutionId} was refused because the lease was lost: keeping entry`,
  );
}

async function retakeOrFail(
  ctx: FlushContext,
  targets: readonly LateWriteTarget[],
  originalError?: unknown,
): Promise<boolean> {
  const retake = ctx.retakeAboveFence;
  if (retake === undefined)
    // Stryker disable next-line StringLiteral: equivalent: failFinal only reads errorRecordOf(error).code ("Error"), never message
    return failFinal(ctx, targets, originalError ?? new Error("pause-fenced without lease retake"));
  const result = await retake();
  if (result.ok) return true;
  if (result.reason === "erased") {
    handleErased(ctx, targets, result.error ?? originalError);
    return false;
  }
  if (result.reason === "taken-by-other") {
    ctx.markUnstored();
    warn(
      ctx,
      "execution.late-write-refused",
      `late write of ${targets.map((t) => t.nodeName).join(", ")} in execution ${ctx.tree.rootExecutionId} could not retake above the pause fence because another instance took the lease: keeping entry for handover`,
    );
    const cause =
      originalError instanceof Error
        ? originalError
        : new Error("another instance took the lease above the pause fence");
    ctx.leaveToExpire(cause);
    throw cause;
  }
  return failFinal(ctx, targets, result.error);
}

async function retrySleep(ctx: FlushContext, nodeName: string, attempt: number): Promise<void> {
  try {
    if (attempt === 1) await new Promise<void>(setImmediate);
    else await ctx.clock.sleep(waitOf(Math.min(1000, 100 * 2 ** (attempt - 2))), ctx.leaseSignal);
  } catch (error) {
    refuseLost(ctx, nodeName);
    throw error;
  }
}

const shouldFailFinal = (ctx: FlushContext, kind: LateWriteErrorKind, attempt: number): boolean =>
  kind === "final" || attempt > LATE_WRITE_MAX_RETRIES || ctx.interruption()?.aborted === true;

async function handleFlushError(
  ctx: FlushContext,
  target: LateWriteTarget,
  remaining: readonly LateWriteTarget[],
  state: { attempt: number; retaken: boolean },
  error: unknown,
): Promise<"continue" | "stop"> {
  const kind = classifyLateWriteError(error);
  if (kind === "erased") {
    handleErased(ctx, [target], error);
    return "stop";
  }
  if (kind === "pause-fenced" && !state.retaken) {
    state.retaken = true;
    return (await retakeOrFail(ctx, [target, ...remaining], error)) ? "continue" : "stop";
  }
  if (kind === "lease-lost" || ctx.leaseSignal?.aborted === true) {
    refuseLost(ctx, target.nodeName);
    throw error;
  }
  if (shouldFailFinal(ctx, kind, state.attempt))
    await failFinal(ctx, [target, ...remaining], error);
  await retrySleep(ctx, target.nodeName, state.attempt);
  // Stryker disable next-line StringLiteral: equivalent: flushSingle only checks next === "stop"
  return "continue";
}

async function flushSingle(
  ctx: FlushContext,
  target: LateWriteTarget,
  remaining: readonly LateWriteTarget[],
  state: { retaken: boolean },
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await storeLateWrites(target);
      return true;
    } catch (error) {
      const step = { attempt, retaken: state.retaken };
      const next = await handleFlushError(ctx, target, remaining, step, error);
      const didRetake = !state.retaken && step.retaken;
      state.retaken = step.retaken;
      if (next === "stop") return false;
      if (didRetake) attempt -= 1;
    }
  }
}

const refuseRest = (ctx: FlushContext, targets: readonly LateWriteTarget[]): void => {
  // Stryker disable next-line CallExpression: equivalent: refuseRest is only called with a non-empty slice and refuseLost calls markUnstored for each target
  ctx.markUnstored();
  for (const t of targets) refuseLost(ctx, t.nodeName);
};

/**
 * Persists all captured late writes. Checks `isPauseFenced` only when there are writes to flush
 * so idle passes and non-writing waits pay zero reads. Never swallows a failed write.
 */
export async function flushTargets(
  ctx: FlushContext,
  targets: readonly LateWriteTarget[],
): Promise<void> {
  if (targets.length === 0) return;
  // Stryker disable next-line ObjectLiteral: equivalent: undefined retaken is falsy like false until set to true
  const state = { retaken: false };
  if (ctx.isPauseFenced !== undefined && (await ctx.isPauseFenced())) {
    state.retaken = true;
    if (!(await retakeOrFail(ctx, targets))) return;
  }
  for (const [i, target] of targets.entries()) {
    if (ctx.leaseSignal?.aborted === true) {
      refuseRest(ctx, targets.slice(i));
      return;
    }
    if (!(await flushSingle(ctx, target, targets.slice(i + 1), state))) return;
  }
}
