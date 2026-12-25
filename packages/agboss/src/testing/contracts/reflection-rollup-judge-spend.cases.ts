import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { JudgeSpendMetrics } from "../../infrastructure/reflection-rollup-types.js";
import type {
  ReflectionScoreClaim,
  ReflectionScoreSettlement,
} from "../../infrastructure/reflection-score-types.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  claimOf,
  deltaOf,
  everyBucket,
  metricsOf,
  settlementOf,
} from "./reflection-rollup-data.js";
import { againAt } from "./reflection-rollup-score-lease.cases.js";

/**
 * What the judges of kept runs cost, as the reflection rollup contract books it (#1664): in the run's bucket, by the write that ends
 * the claim, whatever that end is — so a settlement delivered again books nothing more.
 */

type Instances = ContractInstances<ReflectionRollupRepository>;

const COST: JudgeSpendMetrics = {
  judgeCalls: 1,
  judgeSpendMicros: 10_000,
  judgeTokens: 120,
  estimatedJudgeCalls: 2,
  estimatedJudgeSpendMicros: 20_000,
  estimatedJudgeTokens: 240,
};

const costDelta = (
  { tenantId, rootExecutionId }: ReflectionScoreClaim,
  verdict: { readonly judgePassedRuns?: number } = {},
) => deltaOf({ tenantId, rootExecutionId, metrics: metricsOf({ ...COST, ...verdict }) });

/** The ends of a claim: a verdict, a paid call without one, and a call of which only an estimate is known. */
const ENDS: readonly (readonly [string, Partial<ReflectionScoreSettlement>])[] = [
  ["scored", { state: "scored", passed: true }],
  ["failed", { state: "failed", passed: undefined }],
  ["released", { state: "released", passed: undefined, spendMicros: 0, tokens: 0 }],
];

export const JUDGE_SPEND_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  ...ENDS.map(([state, end]): ContractCase<ReflectionRollupRepository> => ({
    name: `what a ${state} run's judge cost is booked once, however often its settlement is delivered, apart from the run's own spend`,
    run: async ({ first, second }: Instances): Promise<void> => {
      const claim = claimOf();
      await first.claimScore(claim);
      const settlement = settlementOf(claim, { ...end, delta: costDelta(claim) });

      const settled = await Promise.all([
        first.settleScore(settlement),
        second.settleScore(settlement),
      ]);
      // the answer was lost and the caller asks again
      expect(await first.settleScore(settlement)).toBe(false);

      expect(settled.filter(Boolean)).toHaveLength(1);
      expect(await everyBucket(second)).toMatchObject([{ ...COST, totalSpendMicros: 0 }]);
    },
  })),
  {
    name: "a holder that was taken over books nothing; the one that took over does",
    run: async ({ first, second }: Instances): Promise<void> => {
      const lost = claimOf();
      await first.claimScore(lost);
      const taken = againAt(lost, 10);
      await second.claimScore(taken);
      const passed = { judgePassedRuns: 1 };

      const late = settlementOf(lost, { delta: costDelta(lost, passed) });
      expect(await first.settleScore(late)).toBe(false);
      expect(await everyBucket(first)).toEqual([]);
      await second.settleScore(settlementOf(taken, { delta: costDelta(taken, passed) }));
      expect(await everyBucket(first)).toMatchObject([{ ...COST, ...passed }]);
    },
  },
];
