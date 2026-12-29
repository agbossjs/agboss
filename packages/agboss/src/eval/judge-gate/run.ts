import {
  evaluateJudgeGate,
  type JudgeGateProfile,
  type JudgeGateReport,
  type JudgeTrial,
} from "./gate.js";
import type { JudgeFixture } from "./fixtures.js";
import { EvalStoreError } from "../run/store-not-isolated-error.js";

/**
 * A Judge Gate run (#871): the judge on every fixture, `runs` times each, then the gate's decision.
 * What runs the judge once is the caller's (`judgeOnce`): the application's real model judge in a
 * gate, a stub in a test — the gate never knows which.
 */

/** What one run of a judge on a fixture gave. */
export interface JudgeOnceResult {
  /** The verdict; `undefined` when the run threw or gave none. */
  readonly passed: boolean | undefined;
  /** What the run cost, in USD. */
  readonly spentUsd?: number;
}

/** Runs the judge once on a fixture; a rejection is a run without a verdict, never an error of the gate. */
export type JudgeOnce = (fixture: JudgeFixture, run: number) => Promise<JudgeOnceResult>;

/** What a Judge Gate run is asked for. */
export interface RunJudgeGateOptions {
  readonly fixtures: readonly JudgeFixture[];
  readonly profile: JudgeGateProfile;
  /** Runs of the judge per fixture; default 1. */
  readonly runs?: number;
  /** Stops before a run that would pass this spend (USD); the trials left are runs without a verdict. */
  readonly maxSpendUsd?: number;
  readonly judgeOnce: JudgeOnce;
}

/** The gate's report, and what the runs cost. */
export interface JudgeGateRun {
  readonly report: JudgeGateReport;
  readonly spentUsd: number;
  /** Runs left unrun because `maxSpendUsd` was reached. */
  readonly unrun: number;
}

/**
 * Runs the judge on each fixture `runs` times, in order, and decides. A fixture is never skipped to
 * save spend: a run the budget forbids is a trial without a verdict, so the gate says `Inconclusive`
 * instead of trusting a part.
 */
export async function runJudgeGate(options: RunJudgeGateOptions): Promise<JudgeGateRun> {
  const { fixtures, profile, judgeOnce, maxSpendUsd } = options;
  const runs = Math.max(1, Math.floor(options.runs ?? 1));
  const trials: JudgeTrial[] = [];
  let spentUsd = 0;
  let unrun = 0;
  for (const fixture of fixtures) {
    for (let run = 0; run < runs; run += 1) {
      const isOverBudget = maxSpendUsd !== undefined && spentUsd >= maxSpendUsd;
      if (isOverBudget) {
        unrun += 1;
        trials.push({ fixtureId: fixture.id, kind: fixture.kind, passed: undefined });
        continue;
      }
      const result = await judgeOnce(fixture, run).catch((error: unknown): JudgeOnceResult => {
        if (error instanceof EvalStoreError) throw error;
        return { passed: undefined };
      });
      spentUsd += result.spentUsd ?? 0;
      trials.push({ fixtureId: fixture.id, kind: fixture.kind, passed: result.passed });
    }
  }
  return { report: evaluateJudgeGate(trials, profile), spentUsd, unrun };
}
