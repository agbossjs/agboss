import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ReflectionScoreClaim } from "../../infrastructure/reflection-score-types.js";
import type { ContractCase } from "./define.js";
import {
  claimOf,
  deltaOf,
  everyBucket,
  metricsOf,
  settlementOf,
} from "./reflection-rollup-data.js";
import { JUDGE_SPEND_CASES } from "./reflection-rollup-judge-spend.cases.js";
import { againAt, minuteOf, SCORE_LEASE_CASES } from "./reflection-rollup-score-lease.cases.js";
import type { ReflectionRollupTarget } from "./reflection-rollup-target.js";

/**
 * The reflection rollup contract's claims (#1664): a judge's model costs money, so a run is claimed before it is called. One
 * instance holds a claim; one that died is taken over once its time is up; only the holder's verdict is kept, with its counter.
 */

/** What a passed verdict adds to the bucket of the claim's run. */
const passedDelta = ({ tenantId, rootExecutionId }: ReflectionScoreClaim) =>
  deltaOf({ tenantId, rootExecutionId, metrics: metricsOf({ judgePassedRuns: 1 }) });

const passedRuns = async (store: ReflectionRollupRepository): Promise<number> =>
  (await everyBucket(store)).reduce((sum, bucket) => sum + bucket.judgePassedRuns, 0);

const SCORE_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  ...SCORE_LEASE_CASES,
  ...JUDGE_SPEND_CASES,
  {
    name: "of claims two instances make at once, one gets the run",
    run: async ({ first, second }) => {
      const claim = claimOf();
      const made = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          (index % 2 === 0 ? first : second).claimScore(againAt(claim, 0)),
        ),
      );

      expect(made.filter((one) => one.isClaimed)).toEqual([{ isClaimed: true, lostAttempts: 0 }]);
      expect(made.find((one) => !one.isClaimed)).toEqual({ isClaimed: false, state: "claimed" });
    },
  },
  {
    name: "another judge, and another tenant's run of the same id, are claimed beside it",
    run: async ({ first, second }) => {
      const claim = claimOf();
      await first.claimScore(claim);
      const { rootExecutionId } = claim;

      const free = { isClaimed: true, lostAttempts: 0 };
      expect(await second.claimScore(claimOf({ rootExecutionId, judgeHash: "judge-2" }))).toEqual(
        free,
      );
      expect(await second.claimScore(claimOf({ rootExecutionId, tenantId: "globex" }))).toEqual(
        free,
      );
    },
  },
  {
    name: "a settled run is claimed no more, whatever its verdict and however late",
    run: async ({ first, second }) => {
      const scored = claimOf();
      const failed = claimOf();
      await first.claimScore(scored);
      await first.claimScore(failed);
      expect(await first.settleScore(settlementOf(scored, { passed: false }))).toBe(true);
      expect(
        await first.settleScore(settlementOf(failed, { state: "failed", passed: undefined })),
      ).toBe(true);

      expect(await second.claimScore(againAt(scored, 60))).toEqual({
        isClaimed: false,
        state: "scored",
      });
      expect(await second.claimScore(againAt(failed, 60))).toEqual({
        isClaimed: false,
        state: "failed",
      });
    },
  },
  {
    name: "the verdict of a holder that was taken over is not kept, and counts nothing; the new holder's is",
    run: async ({ first, second }) => {
      const lost = claimOf();
      await first.claimScore(lost);
      const taken = againAt(lost, 10);
      await second.claimScore(taken);
      const delta = passedDelta(lost);

      expect(await first.settleScore(settlementOf(lost, { delta }))).toBe(false);
      expect(await passedRuns(first)).toBe(0);
      expect(await second.settleScore(settlementOf(taken, { delta }))).toBe(true);
      expect(await passedRuns(first)).toBe(1);
    },
  },
  {
    name: "a verdict is counted once, however often its settlement is delivered, also after its time when nobody took it over",
    run: async ({ first, second }) => {
      const claim = claimOf();
      await first.claimScore(claim);
      const settlement = settlementOf(claim, { delta: passedDelta(claim) });

      const settled = await Promise.all([
        first.settleScore(settlement),
        second.settleScore(settlement),
        first.settleScore(settlement),
      ]);

      expect(settled.filter(Boolean)).toHaveLength(1);
      expect(await passedRuns(second)).toBe(1);
    },
  },
  {
    name: "a run nobody claimed is not settled, and a released one is claimed anew",
    run: async ({ first, second }) => {
      const claim = claimOf();
      expect(await first.settleScore(settlementOf(claim))).toBe(false);
      await first.claimScore(claim);
      const released = { state: "released", passed: undefined, spendMicros: 0, tokens: 0 } as const;
      expect(await first.settleScore(settlementOf(claim, released))).toBe(true);

      expect(await second.claimScore(againAt(claim, 1))).toEqual({
        isClaimed: true,
        lostAttempts: 0,
      });
    },
  },
  {
    name: "the sweep removes a score at its expiresAt, not before",
    run: async ({ first, second }) => {
      const claim = claimOf({ expiresAt: minuteOf(30) });
      await first.claimScore(claim);

      expect(await second.deleteExpiredBefore(minuteOf(29), 10)).toBe(0);
      expect(await second.deleteExpiredBefore(minuteOf(30), 10)).toBe(1);
      expect(await first.settleScore(settlementOf(claim))).toBe(false);
    },
  },
  {
    name: "what is no claim and no settlement is refused, nothing written",
    run: async ({ first, second }) => {
      const claim = claimOf();
      const invalid = { code: "reflection.invalid-delta" };
      const claimsRefused = [
        { ...claim, judgeHash: "" },
        { ...claim, claimedUntil: claim.claimedAt },
        { ...claim, claimedAt: new Date(Number.NaN) },
        { ...claim, expiresAt: minuteOf(5) },
      ];
      for (const one of claimsRefused)
        await expect(first.claimScore(one)).rejects.toMatchObject(invalid);
      expect(await second.claimScore(claim)).toMatchObject({ isClaimed: true });

      const settlementsRefused = [
        settlementOf(claim, { spendMicros: 0.5 }),
        settlementOf(claim, { tokens: -1 }),
        settlementOf(claim, { passed: undefined }),
        settlementOf(claim, { state: "failed" }),
        settlementOf(claim, { delta: deltaOf() }),
        settlementOf(claim, { state: "failed", passed: undefined, delta: passedDelta(claim) }),
      ];
      for (const one of settlementsRefused)
        await expect(first.settleScore(one)).rejects.toMatchObject(invalid);
      expect(await everyBucket(first)).toEqual([]);
      expect(await second.settleScore(settlementOf(claim))).toBe(true);
    },
  },
];

/** The claims' cases, and the tree's terminal fence as `target` sets it. */
export const reflectionScoreCases = (
  target: ReflectionRollupTarget,
): readonly ContractCase<ReflectionRollupRepository>[] => [
  ...SCORE_CASES,
  {
    name: "a tree erased before the claim, or between the claim and the verdict, refuses both; nothing of the verdict is kept",
    run: async ({ first, second }) => {
      const claim = claimOf({ rootExecutionId: "run-erased" });
      await first.claimScore(claim);
      await target.markTreeErased({ tenantId: "acme", rootExecutionId: "run-erased" });

      const erased = { code: "execution.erased" };
      const settlement = settlementOf(claim, { delta: passedDelta(claim) });
      await expect(first.settleScore(settlement)).rejects.toMatchObject(erased);
      await expect(second.claimScore(againAt(claim, 20))).rejects.toMatchObject(erased);
      expect(await everyBucket(second)).toEqual([]);
    },
  },
];
