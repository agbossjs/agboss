import { usd, type Usd } from "../../units/index.js";

/**
 * The suite's spend meter (#884, `--max-spend` / `--max-tokens` of #864): one per run, shared by every
 * attempt and worker. `charge` adds an attempt's spend and says whether a limit is now reached, in one
 * synchronous step — two workers charging at once never both see room that only one has — and
 * `isExceeded` is what a worker asks before it starts an attempt. An attempt in flight is never
 * killed: the overshoot is at most the attempts running when the limit was reached.
 */

/** Which limit stopped the run. */
export enum EvalBudgetLimit {
  Spend = "spend",
  Tokens = "tokens",
}

/** What a suite's run may spend; each limit is optional. */
export interface EvalBudget {
  readonly maxSpendUsd?: Usd;
  readonly maxTokens?: number;
}

/** What the meter counted, for the artifact. */
export interface EvalBudgetReport {
  readonly maxSpendUsd?: Usd;
  readonly maxTokens?: number;
  readonly spentUsd: Usd;
  readonly spentTokens: number;
  /** The limit that was reached; absent while none was. */
  readonly exceeded?: EvalBudgetLimit;
}

export class SpendMeter {
  #spentUsd = 0;
  #spentTokens = 0;
  #exceeded: EvalBudgetLimit | undefined;

  constructor(private readonly budget: EvalBudget = {}) {
    for (const [name, value] of [
      ["maxSpendUsd", budget.maxSpendUsd],
      ["maxTokens", budget.maxTokens],
    ] as const)
      if (value !== undefined && (!Number.isFinite(value) || value < 0))
        throw new RangeError(`${name}: a number from 0, got ${String(value)}`);
    this.#check();
  }

  /** Adds an attempt's spend; the limit it reached, if any (the first one stays). */
  charge(spend: { readonly usd: number; readonly tokens: number }): EvalBudgetLimit | undefined {
    this.#spentUsd += spend.usd;
    this.#spentTokens += spend.tokens;
    this.#check();
    return this.#exceeded;
  }

  /** Whether a limit is reached: no new attempt starts. */
  isExceeded(): boolean {
    return this.#exceeded !== undefined;
  }

  #check(): void {
    if (this.#exceeded !== undefined) return;
    const { maxSpendUsd, maxTokens } = this.budget;
    if (maxSpendUsd !== undefined && this.#spentUsd >= maxSpendUsd)
      this.#exceeded = EvalBudgetLimit.Spend;
    else if (maxTokens !== undefined && this.#spentTokens >= maxTokens)
      this.#exceeded = EvalBudgetLimit.Tokens;
  }

  report(): EvalBudgetReport {
    return {
      ...(this.budget.maxSpendUsd === undefined ? {} : { maxSpendUsd: this.budget.maxSpendUsd }),
      ...(this.budget.maxTokens === undefined ? {} : { maxTokens: this.budget.maxTokens }),
      spentUsd: usd(this.#spentUsd),
      spentTokens: this.#spentTokens,
      ...(this.#exceeded === undefined ? {} : { exceeded: this.#exceeded }),
    };
  }
}

/** What a run's options say it may spend: only the limits given. */
export const budgetOf = (options: {
  readonly maxSpendUsd?: Usd | undefined;
  readonly maxTokens?: number | undefined;
}): EvalBudget => ({
  ...(options.maxSpendUsd === undefined ? {} : { maxSpendUsd: options.maxSpendUsd }),
  ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
});

/** Whether a run's options set a limit: then the artifact carries a `budget`. */
export const hasBudget = (options: {
  readonly maxSpendUsd?: Usd | undefined;
  readonly maxTokens?: number | undefined;
}): boolean => options.maxSpendUsd !== undefined || options.maxTokens !== undefined;

/** The meter of a run: the one a run of several suites shares, else one made of its own limits. */
export const meterOfRun = (options: {
  readonly meter?: SpendMeter | undefined;
  readonly maxSpendUsd?: Usd | undefined;
  readonly maxTokens?: number | undefined;
}): SpendMeter => options.meter ?? new SpendMeter(budgetOf(options));

/** The artifact's `budget` field: there when the run has a limit or shares a meter. */
export function budgetFieldOf(
  options: {
    readonly meter?: SpendMeter | undefined;
    readonly maxSpendUsd?: Usd | undefined;
    readonly maxTokens?: number | undefined;
  },
  meter: SpendMeter,
): { readonly budget?: EvalBudgetReport } {
  const budget = budgetReportOf(options, meter);
  return budget === undefined ? {} : { budget };
}

/** What the artifact says of the limits: absent when the run has none (and no shared meter). */
export const budgetReportOf = (
  options: {
    readonly meter?: SpendMeter | undefined;
    readonly maxSpendUsd?: Usd | undefined;
    readonly maxTokens?: number | undefined;
  },
  meter: SpendMeter,
): EvalBudgetReport | undefined =>
  hasBudget(options) || options.meter !== undefined ? meter.report() : undefined;
