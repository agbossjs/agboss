import type { PeriodCap } from "../eval/period-spend-ledger.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * The limits per period of a trigger's eval (#726), as the policy writes them — the gate's own `maxSpendPerPeriod` and
 * the project's `eval.maxSpendPerPeriod` — and the policy a stage runs under once its limits are clamped to what the
 * period has left.
 */

/** `2 USD` → 2. */
const usdOf = (text: string): number => Number(text.slice(0, -" USD".length));

type PeriodLines = NonNullable<NonNullable<GatesPolicy["eval"]>["maxSpendPerPeriod"]>;

const capOf = (scope: PeriodCap["scope"], lines: PeriodLines): PeriodCap => ({
  scope,
  window: lines.window,
  ...(lines.maxSpend === undefined ? {} : { maxSpendUsd: usdOf(lines.maxSpend) }),
  ...(lines.maxTokens === undefined ? {} : { maxTokens: lines.maxTokens }),
});

/** The limits per period a trigger's eval meets: its gate's own and the project's. */
export function periodCapsOf(policy: GatesPolicy, trigger: Trigger): readonly PeriodCap[] {
  const own = policy.gates?.[trigger]?.maxSpendPerPeriod;
  const project = policy.eval?.maxSpendPerPeriod;
  return [
    ...(own === undefined ? [] : [capOf("gate", own)]),
    ...(project === undefined ? [] : [capOf("project", project)]),
  ];
}

/** A USD amount as the policy writes one, rounded down to a millionth: a clamp never grows a limit. */
const usdText = (usd: number): string =>
  `${(Math.floor(usd * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/u, "")} USD`;

/** What one run may spend: the stage's own limits, clamped to what every cap leaves. */
export interface Allowance {
  readonly usd: number | undefined;
  readonly tokens: number;
}

/** The policy the stage runs under: the trigger's eval limits replaced by the allowance. */
export function clampedPolicy(
  policy: GatesPolicy,
  trigger: Trigger,
  allowance: Allowance,
): GatesPolicy {
  const gate = policy.gates?.[trigger];
  return {
    ...policy,
    gates: {
      ...policy.gates,
      [trigger]: {
        ...gate,
        eval: {
          ...gate?.eval,
          maxTokens: allowance.tokens,
          ...(allowance.usd === undefined ? {} : { maxSpend: usdText(allowance.usd) }),
        },
      },
    },
  };
}
