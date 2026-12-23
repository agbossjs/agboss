import type {
  AnomalyBucketKind,
  ReflectionAnomalySample,
  ReflectionFeedbackDelta,
} from "../infrastructure/reflection-rollup-types.js";
import { summaryOf } from "./anomaly-sample.js";
import { bucketKeyOf } from "./bucket-key.js";
import { durationOf } from "./histogram.js";
import type { EndedRunFacts, ReflectionSettings } from "./run-facts.js";

/** What a feedback on a kept run adds to the rollups (#1664): its counters, and the disagreement of a judge and a person. */

/** What a person said of the run. */
export interface FeedbackFacts {
  readonly recordedAt: Date;
  /** From -1 (bad) to 1 (good). */
  readonly score: number;
}

/** A delta (and sample) of a feedback, or the reason the recorder refuses it. */
export type FeedbackRollup =
  | {
      readonly delta: ReflectionFeedbackDelta;
      readonly anomaly?: ReflectionAnomalySample | undefined;
    }
  | { readonly refused: string };

/** Whether the run's judges passed it (`true`), failed it (`false`), or never looked (`undefined`). */
function judgedOk(run: EndedRunFacts): boolean | undefined {
  const verdicts = run.steps.flatMap((step) => step.judgeVerdicts);
  if (verdicts.length === 0) return undefined;
  const failed = run.steps.some((step) => {
    if (step.judgeVerdicts.length === 0) return false;
    const last = Math.max(...step.judgeVerdicts.map((verdict) => verdict.attempt));
    return step.judgeVerdicts.some((verdict) => verdict.attempt === last && !verdict.passed);
  });
  return !failed;
}

/** The delta of a feedback on `run`, and the sample a bad score or a disagreement leaves. */
export function feedbackRollupOf(
  run: EndedRunFacts,
  feedback: FeedbackFacts,
  settings: ReflectionSettings,
): FeedbackRollup {
  const { score, recordedAt } = feedback;
  if (!Number.isFinite(score)) return { refused: "the score is no number" };
  const key = bucketKeyOf(run, recordedAt, settings);
  if ("refused" in key) return key;
  const isDisagreement = judgedOk(run) === score < 0 && score !== 0;
  const delta: ReflectionFeedbackDelta = {
    ...key,
    rootExecutionId: run.executionId,
    feedbackPositive: Number(score > 0),
    feedbackNegative: Number(score < 0),
    judgeHumanDisagreements: Number(isDisagreement),
    expiresAt: new Date(recordedAt.getTime() + settings.rollupTtlMs),
    anomalyReservoirPerBucket: settings.anomalyReservoirPerBucket,
  };
  if (settings.anomalyReservoirPerBucket === 0 || !(isDisagreement || score < 0)) return { delta };
  const kind = isDisagreement ? "judge-human-disagreement" : "negative-feedback";
  return { delta, anomaly: sampleOf(run, kind, recordedAt, settings) };
}

/** The sample of the run a feedback is on. */
const sampleOf = (
  run: EndedRunFacts,
  bucketKind: AnomalyBucketKind,
  recordedAt: Date,
  settings: ReflectionSettings,
): ReflectionAnomalySample => ({
  tenantId: run.tenantId,
  anomalyId: `${run.executionId}:${bucketKind}`,
  executionId: run.executionId,
  threadId: run.threadId,
  ownerId: run.ownerId,
  workflow: run.workflow,
  buildId: run.buildId,
  profile: run.profile,
  experimentId: run.experimentId,
  variantId: run.variantId,
  isShadowDryRun: run.isShadowDryRun,
  bucketKind,
  recordedAt,
  spendMicros: Math.round(run.spend.totalUsd * 1_000_000),
  durationMs: durationOf(run.durationMs),
  structuralSummaryJson: summaryOf(run),
  maskedPreviewPayload: null,
  expiresAt: new Date(recordedAt.getTime() + settings.anomalyTtlMs),
});
