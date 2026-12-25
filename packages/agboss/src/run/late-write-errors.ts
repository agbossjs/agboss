import { errorRecordOf } from "../core/error-record.js";
import type { UnknownEffect } from "../flow/runtime/compensation/unknown-effects.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import {
  IncompatibleLangGraphError,
  type LateWriteTarget,
} from "../langchain-adapter/late-writes.js";

/**
 * Pure error classification and target-effect mapping for late-write persistence
 * (`late-write-flush.ts`, #1852).
 */

/** Max retry attempts for transient late-write errors while the lease is held. */
export const LATE_WRITE_MAX_RETRIES = 3;

export type LateWriteErrorKind = "erased" | "pause-fenced" | "lease-lost" | "final" | "transient";

export type AboveFenceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "taken-by-other" | "erased"; readonly error?: unknown }
  | { readonly ok: false; readonly reason: "failed"; readonly error: unknown };

const LEASE_LOST_CODES: ReadonlySet<string> = new Set([
  "execution.lease-lost",
  "execution.lease-lost.fenced",
  "execution.lease-lost.not-started",
]);
const FINAL_CODES: ReadonlySet<string> = new Set([
  "execution.stopped.fenced",
  "execution.cancelled.fenced",
]);

/** Explicit classification of any error thrown by `storeLateWrites`. */
export function classifyLateWriteError(error: unknown): LateWriteErrorKind {
  if (
    error instanceof IncompatibleLangGraphError ||
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof SyntaxError ||
    error instanceof ReferenceError
  )
    return "final";
  const code = errorRecordOf(error).code;
  if (code === "execution.erased") return "erased";
  if (code === "execution.paused.fenced") return "pause-fenced";
  if (LEASE_LOST_CODES.has(code)) return "lease-lost";
  return FINAL_CODES.has(code) ? "final" : "transient";
}

export const effectsOfTargets = (
  tree: ExecutionTree,
  executionId: string | undefined,
  targets: readonly LateWriteTarget[],
): readonly UnknownEffect[] =>
  targets.map((target) => ({
    name: target.nodeName,
    executionId: executionId ?? tree.rootExecutionId,
  }));
