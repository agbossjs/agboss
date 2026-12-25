import type { SpendMeter } from "../eval/run/spend-meter.js";
import { CostSource } from "../finops/cost-source.js";
import type { JudgeSpendMetrics } from "../infrastructure/reflection-rollup-types.js";
import { totalCost, totalTokens, type UsageRecord } from "../finops/usage.js";

/**
 * What the judges of one scoring cost, as its limits count it (#1664): what the provider said, and an estimate where nobody can know —
 * a call that failed without an answer may have been billed, and so may the one of an instance that died.
 */

/** So many calls of unknown cost in a row are an outage: asking on would pay, or not, for nothing. */
const UNKNOWN_IN_A_ROW = 3;

/** What of a pair's cost the provider did not say. */
export interface UnknownSpend {
  /** The judge's name: its calls of unknown cost make a row of their own. */
  readonly judge: string;
  /** The holders before this one that never settled, 0 of a judge of code: each counts as much as this one, or as the dearest call when this one did not ask the judge's model. */
  readonly lostAttempts: number;
  /** Whether the judge's call failed and nothing says what it cost. */
  readonly isUnknown: boolean;
  /** Whether the judge's own model answered and said its cost: only that ends its row of unknown ones. */
  readonly isTold: boolean;
}

/** What a judged pair cost: as its row keeps it, and as its run's bucket books it. */
export interface PairCost {
  readonly spendMicros: number;
  readonly tokens: number;
  readonly booked: JudgeSpendMetrics;
}

const microsOf = (dollars: number): number => Math.round(dollars * 1_000_000);

interface Cost {
  readonly usd: number;
  readonly tokens: number;
}

const largerOf = (one: Cost, other: Cost): Cost => ({
  usd: Math.max(one.usd, other.usd),
  tokens: Math.max(one.tokens, other.tokens),
});

export class ScoreSpend {
  #hasUnpriced = false;
  /** The calls of unknown cost since any judge told its cost: an outage of what the judges share. */
  #unknownInRow = 0;
  /** Those of each judge since it told its own: another judge that answers does not hide its outage. */
  readonly #unknownOf = new Map<string, number>();
  /** The most a pair cost so far: what one of unknown cost counts as. */
  #dearest: Cost = { usd: 0, tokens: 0 };

  constructor(private readonly meter: SpendMeter) {}

  /** Whether a model that has no price was called: its dollars say nothing. */
  get hasUnpriced(): boolean {
    return this.#hasUnpriced;
  }

  /** Whether the calls fail one after the other and nobody says what they cost: no limit would ever end them. */
  get isUnknown(): boolean {
    return [this.#unknownInRow, ...this.#unknownOf.values()].some(
      (inRow) => inRow >= UNKNOWN_IN_A_ROW,
    );
  }

  /** Counts a judged pair against the limits; what the provider said it cost. */
  charge(
    spent: readonly UsageRecord[],
    { judge, lostAttempts, isUnknown, isTold }: UnknownSpend,
  ): PairCost {
    const known = { usd: totalCost(spent), tokens: totalTokens(spent) };
    this.#hasUnpriced ||= spent.some((one) => one.costSource === CostSource.Unpriced);
    this.#count(judge, isUnknown, isTold);
    const guess = isUnknown ? this.#dearest : { usd: 0, tokens: 0 };
    const own = { usd: known.usd + guess.usd, tokens: known.tokens + guess.tokens };
    // what a lost one paid says nothing of a holder that asked nobody: the run is gone, or its text was refused
    const lost = isTold || isUnknown ? own : largerOf(own, this.#dearest);
    const total = {
      usd: own.usd + lost.usd * lostAttempts,
      tokens: own.tokens + lost.tokens * lostAttempts,
    };
    this.meter.charge(total);
    this.#dearest = largerOf(this.#dearest, known);
    const spendMicros = microsOf(known.usd);
    const booked = {
      judgeCalls: Number(spent.length > 0 && !isUnknown),
      judgeSpendMicros: spendMicros,
      judgeTokens: known.tokens,
      estimatedJudgeCalls: lostAttempts + Number(isUnknown),
      estimatedJudgeSpendMicros: microsOf(total.usd) - spendMicros,
      estimatedJudgeTokens: total.tokens - known.tokens,
    };
    return { spendMicros, tokens: known.tokens, booked };
  }

  /** Counts the rows. A judge of code, or a text refused before the judge's model saw it, says nothing of that model. */
  #count(judge: string, isUnknown: boolean, isTold: boolean): void {
    if (isUnknown) {
      this.#unknownInRow += 1;
      this.#unknownOf.set(judge, (this.#unknownOf.get(judge) ?? 0) + 1);
    } else if (isTold) {
      this.#unknownInRow = 0;
      this.#unknownOf.delete(judge);
    }
  }
}
