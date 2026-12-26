import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type {
  AnomalyBucketKind,
  ReflectionAnomalySample,
} from "../infrastructure/reflection-rollup-types.js";
import { durationOf } from "./histogram.js";
import { isCode, MAX_VISITS_CODE, TOOL_SPIN_CODE } from "./node-metrics.js";
import type { EndedRunFacts, ReflectionSettings } from "./run-facts.js";

/** The one sample an ended run leaves in the reservoir, by structure only (#1664). */

/** The names of a path a summary keeps. */
const PATH_LIMIT = 200;

/** What a sample is of: its kind, the code that shows it and the node, when a pause names it. */
interface FoundAnomaly {
  readonly kind: AnomalyBucketKind;
  readonly code: string;
  readonly nodeId?: string | undefined;
}

/**
 * The kind of anomaly a run is, `undefined` for one that went well. One run leaves one sample, of the first kind that fits: a tool
 * approval a person declined or edited, a tool spin, a saturated cycle, an incident or a pause nobody answered.
 */
function kindOf(facts: EndedRunFacts): FoundAnomaly | undefined {
  const corrected = facts.pauses?.find((pause) => pause.isCorrected);
  if (corrected !== undefined)
    return { kind: "tool-approval-intervention", code: "", nodeId: corrected.nodeId };
  return kindOfErrors(facts) ?? kindOfAbandoned(facts);
}

/** The run whose pause nobody answered. */
function kindOfAbandoned(facts: EndedRunFacts): FoundAnomaly | undefined {
  const abandoned = facts.pauses?.find((pause) => pause.isAbandoned);
  return abandoned && { kind: "incident-or-abandoned-pause", code: "", nodeId: abandoned.nodeId };
}

/** The kind the run's errors make it. */
function kindOfErrors(facts: EndedRunFacts): FoundAnomaly | undefined {
  const errors = [
    ...facts.steps.flatMap((step) => (step.error === undefined ? [] : [step.error])),
    ...(facts.error ? [facts.error] : []),
  ];
  const spin = errors.find((error) => isCode(error, TOOL_SPIN_CODE));
  if (spin !== undefined) return { kind: "tool-spin", code: TOOL_SPIN_CODE };
  const cycle = errors.find((error) => isCode(error, MAX_VISITS_CODE));
  if (cycle !== undefined) return { kind: "cycle-saturation", code: MAX_VISITS_CODE };
  if (facts.status !== ExecutionHistoryStatus.Failed) return undefined;
  return { kind: "incident-or-abandoned-pause", code: (facts.error ?? errors[0])?.code ?? "" };
}

/** The node whose visit carried `code`, the first. */
const nodeOf = (facts: EndedRunFacts, code: string): string | undefined =>
  facts.steps.find((step) => isCode(step.error, code))?.step.nodeId ??
  facts.steps.find((step) => step.error !== undefined)?.step.nodeId;

/** The summary of the run's structure: names, a status and codes — never a value. */
export function summaryOf(facts: EndedRunFacts): string {
  const nodes: Record<string, { visits: number; errors: number }> = {};
  for (const step of facts.steps) {
    const kept = nodes[step.step.nodeId] ?? { visits: 0, errors: 0 };
    nodes[step.step.nodeId] = {
      visits: kept.visits + 1,
      errors: kept.errors + (step.error ? 1 : 0),
    };
  }
  const codes = new Set<string>(
    facts.steps.flatMap((step) => (step.error ? [step.error.code] : [])),
  );
  if (facts.error !== undefined) codes.add(facts.error.code);
  return JSON.stringify({
    status: facts.status,
    path: facts.path.slice(0, PATH_LIMIT),
    ...(facts.path.length > PATH_LIMIT ? { pathLength: facts.path.length } : {}),
    nodes,
    errorCodes: [...codes].sort(),
  });
}

/**
 * When a sample expires: `recordedAt + anomalyTtlMs`, capped at `recordedAt + effectiveHistoryTtl`
 * when the sample carries a preview so the existing sweep removes it in time (#1664 AC4).
 * A sample without a preview keeps its anomaly expiry.
 */
export function anomalyExpiresAt(
  workflow: string,
  recordedAt: Date,
  maskedPreviewPayload: string | null | undefined,
  settings: ReflectionSettings,
): Date {
  const baseMs = recordedAt.getTime();
  const anomalyExpiryMs = baseMs + settings.anomalyTtlMs;
  if (
    maskedPreviewPayload === null ||
    maskedPreviewPayload === undefined ||
    settings.previewHistoryTtls === undefined
  )
    return new Date(anomalyExpiryMs);
  const previewTtl = settings.previewHistoryTtls.get(workflow);
  const cappedMs = previewTtl === undefined ? baseMs : baseMs + Math.max(0, previewTtl);
  return new Date(Math.min(anomalyExpiryMs, cappedMs));
}

/** The sample of a run, or none: a run that went well and a ring of 0 leave none; a shadow dry run's is marked (Q6). */
export function anomalyOf(
  facts: EndedRunFacts,
  settings: ReflectionSettings,
  spendMicros: number,
): ReflectionAnomalySample | undefined {
  if (settings.anomalyReservoirPerBucket === 0 || facts.isOwnerUnknown === true) return undefined;
  const found = kindOf(facts);
  if (found === undefined) return undefined;
  const errorCode: string | undefined = found.code === "" ? undefined : found.code;
  const maskedPreviewPayload = facts.maskedPreviewPayload ?? null;
  return {
    tenantId: facts.tenantId,
    anomalyId: `${facts.executionId}:${found.kind}`,
    executionId: facts.executionId,
    threadId: facts.threadId,
    ownerId: facts.ownerId,
    workflow: facts.workflow,
    buildId: facts.buildId,
    profile: facts.profile,
    experimentId: facts.experimentId,
    variantId: facts.variantId,
    isShadowDryRun: facts.isShadowDryRun,
    bucketKind: found.kind,
    recordedAt: facts.endedAt,
    primaryNode: found.nodeId ?? nodeOf(facts, found.code),
    errorCode,
    spendMicros,
    durationMs: durationOf(facts.durationMs),
    structuralSummaryJson: summaryOf(facts),
    maskedPreviewPayload,
    expiresAt: anomalyExpiresAt(facts.workflow, facts.endedAt, maskedPreviewPayload, settings),
  };
}
