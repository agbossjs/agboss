import type { PromotionVerdictKind } from "./types.js";

/** Why a variant is rolled back or held from promotion. */
export type VerdictCode =
  | "holds"
  | "holds-unknown"
  | "missing-rollups"
  | "worse"
  | "error"
  | "gross_error"
  | "absolute_failure"
  | "spin"
  | "guardrail_block"
  | "stalled_pause"
  | "execution_p95"
  | "no-control-runs"
  | "collecting-runs"
  | "collecting-window"
  | "not-non-inferior"
  | "cost"
  | "cost-unknown"
  | "latency"
  | "latency-unknown";

export interface VerdictReason {
  readonly code: VerdictCode;
  readonly message: string;
}

/** What the evaluator says of one variant, and why. */
export interface VariantVerdict {
  readonly kind: PromotionVerdictKind;
  readonly reasons: readonly VerdictReason[];
  /** The variant's runs, in the hours that are final, that ended and that no rollup counts: unknown, and never taken for healthy. */
  readonly missingRuns: number;
}

export const reasonOf = (code: VerdictCode, message: string): VerdictReason => ({ code, message });
