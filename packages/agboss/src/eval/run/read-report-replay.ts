import { z } from "zod";
import { storedUsd } from "../../finops/cost-report.js";

/** The parts of a run artifact `--replay-unchanged` adds (#863), read back by `read-report.ts`: loose objects, so a newer artifact's fields pass through. */

const count = z.number().int().nonnegative();

/** What a replayed judge verdict adds to a check: the shape `CheckSchema` spreads in. */
export const replayedCheckShape = {
  isReplayed: z.boolean().optional(),
  replayedUsd: storedUsd.optional(),
  replayedTokens: count.optional(),
};

/** What a recorded run had cost, kept on the run that replays it. */
export const ReplayedCostSchema = z.looseObject({
  executionUsd: storedUsd,
  judgeUsd: storedUsd,
  totalUsd: storedUsd,
  executionTokens: count.optional(),
  recordedAt: z.string(),
});

const ReplayCountsSchema = z.looseObject({ replayed: count, live: count });

/** `replay`: what `--replay-unchanged` replayed and ran live, with the reasons. */
export const ReplaySchema = z.looseObject({
  ttlMs: count,
  runs: ReplayCountsSchema,
  steps: ReplayCountsSchema,
  judges: ReplayCountsSchema,
  savedUsd: z.number().nonnegative(),
  savedTokens: count,
  decisions: z.array(
    z.looseObject({
      kind: z.enum(["run", "step", "judge"]),
      case: z.string(),
      run: z.number().int().positive(),
      judge: z.string().optional(),
      node: z.string().optional(),
      visit: z.number().int().positive().optional(),
      copy: z.number().int().positive().optional(),
      item: count.optional(),
      outcome: z.enum(["replayed", "live"]),
      reason: z.string().optional(),
      invalidations: z.array(z.string()).optional(),
      savedLatencyMs: z.number().nonnegative().optional(),
      savedRetries: count.optional(),
    }),
  ),
});
