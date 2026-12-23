import type {
  ReflectionAnomalySample,
  ReflectionFeedbackDelta,
} from "../infrastructure/reflection-rollup-types.js";
import { summaryOf } from "./anomaly-sample.js";
import { nameOf } from "./names.js";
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

/** The delta of a feedback on `run`, and the sample a bad score leaves. */
export function feedbackRollupOf(
  run: EndedRunFacts,
  feedback: FeedbackFacts,
  settings: ReflectionSettings,
): FeedbackRollup {
  if (!Number.isFinite(feedback.score)) return { refused: "the score is no number" };
  const names = [run.workflow, run.buildId, run.profile];
  const ids = [run.experimentId ?? "", run.variantId ?? ""];
  if (
    names.some((name) => nameOf(name) === undefined) ||
    ids.some((id) => id !== "" && nameOf(id) === undefined)
  )
    return { refused: "the run has a name no rollup may key by" };
  const ok = judgedOk(run);
  const isDisagreement =
    ok !== undefined && ((ok && feedback.score < 0) || (!ok && feedback.score > 0));
  const width = settings.bucketWidthMs;
  const delta: ReflectionFeedbackDelta = {
    tenantId: run.tenantId,
    rootExecutionId: run.executionId,
    bucketStartMs: Math.floor(feedback.recordedAt.getTime() / width) * width,
    bucketWidthMs: width,
    workflow: run.workflow,
    buildId: run.buildId,
    profile: run.profile,
    experimentId: run.experimentId ?? "",
    variantId: run.variantId ?? "",
    isShadowDryRun: run.isShadowDryRun,
    feedbackPositive: feedback.score > 0 ? 1 : 0,
    feedbackNegative: feedback.score < 0 ? 1 : 0,
    judgeHumanDisagreements: isDisagreement ? 1 : 0,
    expiresAt: new Date(feedback.recordedAt.getTime() + settings.rollupTtlMs),
    anomalyReservoirPerBucket: settings.anomalyReservoirPerBucket,
  };
  const isKept =
    !run.isShadowDryRun &&
    settings.anomalyReservoirPerBucket > 0 &&
    (isDisagreement || feedback.score < 0);
  if (!isKept) return { delta };
  const bucketKind = isDisagreement ? "judge-human-disagreement" : "negative-feedback";
  return {
    delta,
    anomaly: {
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
      bucketKind,
      recordedAt: feedback.recordedAt,
      spendMicros: Math.round(run.spend.totalUsd * 1_000_000),
      durationMs: run.durationMs,
      structuralSummaryJson: summaryOf(run),
      maskedPreviewPayload: null,
      expiresAt: new Date(feedback.recordedAt.getTime() + settings.anomalyTtlMs),
    },
  };
}
