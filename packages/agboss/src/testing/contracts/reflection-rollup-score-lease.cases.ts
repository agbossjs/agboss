import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ReflectionScoreClaim } from "../../infrastructure/reflection-score-types.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { claimOf, HOUR, settlementOf } from "./reflection-rollup-data.js";

type Instances = ContractInstances<ReflectionRollupRepository>;

/** How long a claim of the reflection rollup contract lasts (#1664): until its time is up, unless its holder says that it is still at work. */

/** The `minute`th minute of the hour the claims are made in. */
export const minuteOf = (minute: number): Date => new Date(HOUR + minute * 60_000);

/** The same run claimed again, `minute` minutes into the hour. */
export const againAt = (claim: ReflectionScoreClaim, minute: number): ReflectionScoreClaim =>
  claimOf({
    rootExecutionId: claim.rootExecutionId,
    claimedAt: minuteOf(minute),
    claimedUntil: minuteOf(minute + 10),
  });

/** The cases of a claim's time. */
export const SCORE_LEASE_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "a claim is taken over at its claimedUntil, not before, and every lost one is told",
    run: async ({ first, second }: Instances): Promise<void> => {
      const claim = claimOf();
      await first.claimScore(claim);

      expect(await second.claimScore(againAt(claim, 9))).toMatchObject({ isClaimed: false });
      expect(await second.claimScore(againAt(claim, 10))).toEqual({
        isClaimed: true,
        lostAttempts: 1,
      });
      expect(await first.claimScore(againAt(claim, 19))).toMatchObject({ isClaimed: false });
      expect(await first.claimScore(againAt(claim, 20))).toEqual({
        isClaimed: true,
        lostAttempts: 2,
      });
    },
  },
  {
    name: "the holder that claims again under its claimId keeps the run longer, and no claim is counted as lost",
    run: async ({ first, second }: Instances): Promise<void> => {
      const claim = claimOf({ claimedAt: minuteOf(0), claimedUntil: minuteOf(10) });
      await first.claimScore(claim);
      const longer = { ...claim, claimedAt: minuteOf(8), claimedUntil: minuteOf(18) };

      expect(await first.claimScore(longer)).toEqual({ isClaimed: true, lostAttempts: 0 });
      expect(await second.claimScore(againAt(claim, 17))).toMatchObject({ isClaimed: false });
      expect(await second.claimScore(againAt(claim, 18))).toEqual({
        isClaimed: true,
        lostAttempts: 1,
      });
      // the run is another's now, and a settled one nobody's
      const late = { ...claim, claimedAt: minuteOf(19), claimedUntil: minuteOf(29) };
      expect(await first.claimScore(late)).toEqual({ isClaimed: false, state: "claimed" });
    },
  },
  {
    name: "a holder that claims again after its verdict claims nothing",
    run: async ({ first, second }: Instances): Promise<void> => {
      const claim = claimOf();
      await first.claimScore(claim);
      await first.settleScore(settlementOf(claim));

      expect(await second.claimScore(claim)).toEqual({ isClaimed: false, state: "scored" });
    },
  },
];
