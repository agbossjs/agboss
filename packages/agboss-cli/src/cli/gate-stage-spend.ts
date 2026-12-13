import type { EvalRunReport } from "@agboss/core/eval";

/** What a stage of `gate run` spent (#726): what the period spend ledger settles a run's reservation with. */

/** What a stage spent, in USD and tokens. */
export interface StageSpend {
  readonly usd: number;
  readonly tokens: number;
}

/**
 * What the eval stage's one meter counted: the shared meter's last word over every suite (its count only grows), or a
 * suite's own total where it ran with no meter.
 */
export function spentOfReports(reports: readonly EvalRunReport[]): StageSpend {
  return {
    usd: Math.max(0, ...reports.map((one) => one.budget?.spentUsd ?? one.spend.totalUsd)),
    tokens: Math.max(0, ...reports.map((one) => one.budget?.spentTokens ?? 0)),
  };
}
