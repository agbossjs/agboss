import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history.repository.js";
import type { SpendMeter } from "../run/spend-meter.js";
import { SCORE_ANOMALY_CODE, type TraceScore, type TraceScoresSummary } from "./score-types.js";
import { sampleFractionOf } from "./score-judging.js";
import { scoreTrace, type TraceScorer } from "./score-trace.js";

/**
 * `agboss eval score-traces` over a stream of kept executions (#865): each is scored against every
 * suite of its workflow, the deterministic checks on all of them ($0), a model judge only on the
 * sample and only while the meter has room. The scores arrive at `onScore` in the order of the records,
 * `concurrency` of them in flight; an execution that failed a check is handed to `markAnomaly` when
 * the caller gave one (a live store: the mark keeps a payload compaction from stripping it).
 */

export interface ScoreTracesOptions {
  /** The suites to score against, each on the executions of its workflow. */
  readonly scorers: readonly TraceScorer[];
  /** The fraction of executions a model judge reads, from 0 to 1. */
  readonly sample: number;
  /** Whether model judges may run at all. */
  readonly modelJudges: boolean;
  readonly meter: SpendMeter;
  readonly showText: boolean;
  /** How many records are scored at once (default 1). */
  readonly concurrency?: number;
  readonly onScore: (score: TraceScore) => void;
  /** Writes the anomaly mark `SCORE_ANOMALY_CODE` on a failing execution; `true` when the store has the record. */
  readonly markAnomaly?: (record: ExecutionHistoryRecord, code: string) => Promise<boolean>;
}

/** The scores of one record, one per suite of its workflow; the record's failures marked. */
async function scoresOf(
  record: ExecutionHistoryRecord,
  options: ScoreTracesOptions,
): Promise<{ readonly scores: readonly TraceScore[]; readonly isMarked: boolean }> {
  const matching = options.scorers.filter((scorer) => scorer.workflow === record.workflow.name);
  const judging = {
    modelJudges: options.modelJudges,
    isJudged: (executionId: string): boolean => sampleFractionOf(executionId) < options.sample,
    meter: options.meter,
    showText: options.showText,
  };
  const scores: TraceScore[] = [];
  for (const scorer of matching) scores.push(await scoreTrace(scorer, record, judging));
  const failed = scores.some((score) => score.passed === false);
  const isMarked =
    failed && options.markAnomaly !== undefined
      ? await options.markAnomaly(record, SCORE_ANOMALY_CODE)
      : false;
  return { scores, isMarked };
}

/** What a scoring has counted so far. */
class Tally {
  scored = 0;
  passed = 0;
  failed = 0;
  unchecked = 0;
  compacted = 0;
  noSuite = 0;
  marked = 0;
  spentUsd = 0;
  spentTokens = 0;

  add(score: TraceScore): void {
    this.scored += 1;
    if (score.passed === true) this.passed += 1;
    else if (score.passed === false) this.failed += 1;
    else this.unchecked += 1;
    this.spentUsd += score.spentUsd;
    this.spentTokens += score.spentTokens;
  }

  summary(exceeded: TraceScoresSummary["budgetExceeded"]): TraceScoresSummary {
    return {
      scored: this.scored,
      passed: this.passed,
      failed: this.failed,
      unchecked: this.unchecked,
      skipped: { payloadCompacted: this.compacted, noSuite: this.noSuite },
      marked: this.marked,
      spentUsd: this.spentUsd,
      spentTokens: this.spentTokens,
      ...(exceeded === undefined ? {} : { budgetExceeded: exceeded }),
    };
  }
}

export async function scoreTraces(
  records: AsyncIterable<ExecutionHistoryRecord>,
  options: ScoreTracesOptions,
): Promise<TraceScoresSummary> {
  const tally = new Tally();
  let window: Promise<Awaited<ReturnType<typeof scoresOf>>>[] = [];
  const flush = async (): Promise<void> => {
    for (const { scores, isMarked } of await Promise.all(window)) {
      if (isMarked) tally.marked += 1;
      for (const score of scores) {
        tally.add(score);
        options.onScore(score);
      }
    }
    window = [];
  };
  for await (const record of records) {
    if (record.payloadCompacted === true) tally.compacted += 1;
    else if (!options.scorers.some((scorer) => scorer.workflow === record.workflow.name))
      tally.noSuite += 1;
    else {
      window.push(scoresOf(record, options));
      if (window.length >= (options.concurrency ?? 1)) await flush();
    }
  }
  await flush();
  return tally.summary(options.meter.report().exceeded);
}
