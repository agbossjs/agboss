import { currentDryRunScope } from "../app/dry-run-scope.js";
import { judgesFinish } from "../eval/run/judge-check.js";
import { budgetOf, SpendMeter } from "../eval/run/spend-meter.js";
import { sampleFractionOf } from "../eval/score/score-judging.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";
import type { JudgeHome } from "./judge-certificate.js";
import {
  boundsOf,
  historyOf,
  homeOf,
  judgesOf,
  type KeptHistory,
  type SampleJudge,
} from "./score-request.js";
import { PairScorer, type PairOutcome } from "./score-pair.js";
import { ScoreSpend } from "./score-spend.js";
import { assertScoringKey, turnOf } from "./score-turn.js";
import type {
  ReflectionScoreReport,
  ReflectionScoreRequest,
  ReflectionScoreStop,
  ScoringInstance,
} from "./scoring.js";

/**
 * `ReflectionService.scoreSample` (#1664): scores a share of a workflow's kept, finished runs with the judges the application
 * declares, until the window or a limit ends. It holds nothing itself: what was scored is in the store, so it can be called
 * again, by every instance at once, and a run is paid for once.
 */

const PAGE = 100;

/** The kept runs of the sample, a page at a time, oldest first. */
async function* sampledRuns(
  { history }: KeptHistory,
  { tenantId, workflow }: ReflectionScoreRequest,
  { from, to, sampleRate }: { readonly from: Date; readonly to: Date; readonly sampleRate: number },
): AsyncGenerator<ExecutionHistoryRecord> {
  let cursor: string | undefined;
  do {
    const page = await history.query({
      ...{ tenantId, workflow, from, to, limit: PAGE },
      status: [ExecutionHistoryStatus.Finished],
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const run of page.items)
      if (run.payloadCompacted !== true && sampleFractionOf(run.executionId) < sampleRate)
        yield run;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
}

const NOTHING = { passed: 0, failed: 0, noVerdict: 0, alreadyClaimed: 0, discarded: 0 };

/** Scores the sample `request` asks for on `instance`. */
export async function scoredSample(
  instance: ScoringInstance | undefined,
  request: ReflectionScoreRequest,
): Promise<ReflectionScoreReport> {
  // a dry run is answered by overlays of the stores: it neither pays for verdicts nor leaves any
  if (currentDryRunScope() !== undefined)
    return { ...NOTHING, spentUsd: 0, spentTokens: 0, stoppedBy: "dry-run" };
  if (instance === undefined)
    throw new Error("reflection.scoreSample: the application has not started yet");
  const now = instance.clock.now();
  // the search leaves its end out: a run that started and ended this very millisecond is one of the sample
  const to = new Date(now.getTime() + 1);
  const { from, sampleRate } = boundsOf(request, now);
  assertScoringKey(request.idempotencyKey);
  const home = homeOf(instance, request.workflow);
  const judges = await judgesOf(instance, home, request, now);
  // `judgesOf` refuses a workflow the application does not have
  if (home === undefined) throw new Error(`${request.workflow} is no workflow of the application`);
  const kept = historyOf(instance, home);
  const turn = await turnOf(instance, request);
  if ("report" in turn) return turn.report;
  const meter = new SpendMeter(budgetOf(request));
  meter.charge({ usd: turn.before.spentUsd, tokens: turn.before.spentTokens });
  const spend = new ScoreSpend(meter);
  const goesOn = (): Promise<boolean> => turn.goesOn(meter.report());
  const scorer = new PairScorer(instance, home, kept, spend, goesOn);
  try {
    const pairs = pairsOf(sampledRuns(kept, request, { from, to, sampleRate }), judges, home);
    const report = await scoredPairs({ request, goesOn, meter, spend, scorer, pairs });
    // what the caller, or a provider's outage, cut short goes on when it is asked again under the key
    if (report.stoppedBy === "signal" || report.stoppedBy === "unknown-cost")
      await turn.left(meter.report());
    else if (report.stoppedBy !== "taken-over") await turn.ended(report);
    return report;
  } catch (error) {
    // the error that stopped the work is the one to tell, not that of a store that may be down as well
    await turn.left(meter.report()).catch(() => undefined);
    throw error;
  }
}

/** Every run of the sample with every judge that judges its finish. */
async function* pairsOf(
  runs: AsyncIterable<ExecutionHistoryRecord>,
  judges: readonly SampleJudge[],
  { deps }: JudgeHome,
): AsyncGenerator<readonly [ExecutionHistoryRecord, SampleJudge]> {
  for await (const run of runs)
    for (const judge of judges)
      if (run.finish !== undefined && judgesFinish(deps, judge.meta, run.finish.name))
        yield [run, judge];
}

/** Scores pair after pair until the sample, a limit or the turn ends. */
async function scoredPairs(parts: {
  readonly request: ReflectionScoreRequest;
  /** Says that the work goes on; `false` when another instance took it over. */
  readonly goesOn: () => Promise<boolean>;
  readonly meter: SpendMeter;
  readonly spend: ScoreSpend;
  readonly scorer: PairScorer;
  readonly pairs: AsyncIterable<readonly [ExecutionHistoryRecord, SampleJudge]>;
}): Promise<ReflectionScoreReport> {
  const { request, goesOn, meter, spend, scorer, pairs } = parts;
  const counts: Record<PairOutcome, number> = { ...NOTHING };
  const stopOf = (): ReflectionScoreStop | undefined => {
    if (request.signal?.aborted === true) return "signal";
    if (spend.hasUnpriced && request.maxTokens === undefined) return "unpriced";
    return meter.report().exceeded ?? (spend.isUnknown ? "unknown-cost" : undefined);
  };
  const reportOf = (stoppedBy?: ReflectionScoreStop): ReflectionScoreReport => {
    const { spentUsd, spentTokens } = meter.report();
    return { ...counts, spentUsd, spentTokens, ...(stoppedBy === undefined ? {} : { stoppedBy }) };
  };
  for await (const [run, judge] of pairs) {
    const stoppedBy = stopOf();
    if (stoppedBy !== undefined) return reportOf(stoppedBy);
    if (!(await goesOn())) return reportOf("taken-over");
    counts[await scorer.scored(run, judge)] += 1;
  }
  return reportOf();
}
