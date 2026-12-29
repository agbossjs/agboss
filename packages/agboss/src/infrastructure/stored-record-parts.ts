import { mixedEffectsShape, StoredSkippedUndo } from "./stored-effects.js";
import { z } from "zod";
import { GuardrailSide } from "../components/policy-decorators.js";
import type { ErrorRecord } from "../core/error-record.js";
import { CompensationReason, CompensationStatus } from "../flow/compensation.js";
import type { CompensationRecord } from "../flow/compensation.js";
import { OutdatedReason, type ScopeValueRecord } from "../flow/runtime/records.js";
import type { OutdatedValueRecord } from "../flow/runtime/records.js";
import { ToolCallStatus, type ToolCallRecord } from "../flow/runtime/tool-calls.js";
import type {
  ExecutionStepRecord,
  GuardrailDecisionRecord,
  JudgeVerdictRecord,
} from "../flow/runtime/step-records.js";
import type { StepRecord } from "../flow/context/execution-context.js";
import { storedUsd } from "../finops/cost-report.js";
import { CostCategory, NO_COST_BY_CATEGORY } from "../finops/cost-category.js";
import { CostSource, type CostReport } from "../finops/usage.js";
import type { ExecutionOrigin } from "../mesh/mesh-envelope.js";
import { StoredAnswerSchema } from "../llm/decision-response.js";
import { StoredComponent } from "./stored-step.js";

/**
 * The records an execution keeps (`ExecutionRecord`, #267, #395, #401) as JSON stored them, version
 * tolerant: a field that 0.1.0 already kept is required and checked by its type, one added after
 * (`CostReport.unknownCalls`: 0 before it) is optional or has a default, a key the type does not
 * know is dropped. Parsing a value reads it: what comes out IS the record type, nothing is asserted.
 */

const text = z.string();
const count = z.number();

/** An error as its record keeps it: its class line and its causes (#395). */
export const StoredError: z.ZodType<ErrorRecord> = z.lazy(() =>
  z.object({
    name: text,
    code: text,
    lineage: z.array(text),
    message: text,
    details: z.record(text, z.unknown()).optional(),
    cause: StoredError.optional(),
  }),
);

/** A step: its component, node, visit, copy, item and call — `compensates` only on an undo's. */
export const StoredStepRecord: z.ZodType<StepRecord> = z.lazy(() =>
  z
    .object({
      component: StoredComponent,
      nodeId: text,
      visitNumber: count,
      idempotencyKey: text,
      callId: text.optional(),
      itemIndex: count.optional(),
      copyNumber: count,
      toolLoopIteration: count.optional(),
      validationAttempts: count,
      compensates: StoredStepRecord.optional(),
      isForUndo: z.literal(true).optional(),
    })
    .transform((step): StepRecord => ({
      ...step,
      callId: step.callId,
      itemIndex: step.itemIndex,
      toolLoopIteration: step.toolLoopIteration,
    })),
);

const tokens = {
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
};

const StoredCostLine = z.object({
  caller: text,
  category: z.enum(CostCategory),
  model: text,
  costUsd: storedUsd,
  costSource: z.enum(CostSource),
  servedBy: text.optional(),
  provider: text,
  ...tokens,
});

/** The sums by category; one the version that wrote the record did not know (`shadow-experiment` in 0.1.3) is 0 (#1609). */
const StoredCostByCategory = z
  .partialRecord(z.enum(CostCategory), storedUsd)
  .transform((kept): CostReport["byCategory"] => ({ ...NO_COST_BY_CATEGORY, ...kept }));

/** What a run cost: every sum and token count of `CostReport`. */
export const StoredCostReport: z.ZodType<CostReport> = z.object({
  totalUsd: storedUsd,
  calls: count,
  unknownCalls: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  totalTokens: count,
  byCaller: z.record(text, storedUsd),
  byCategory: StoredCostByCategory,
  byModel: z.record(text, storedUsd),
  byProvider: z.record(text, storedUsd),
  trace: z.array(StoredCostLine),
});

/** The media parts a decision call sent (#1703). */
const StoredMedia = z.array(
  z.object({ mediaType: text, model: text, provider: text.optional(), caller: text }),
);

export const StoredJudgeVerdict: z.ZodType<JudgeVerdictRecord> = z.object({
  judge: StoredComponent,
  attempt: count,
  passed: z.boolean(),
  reason: text.optional(),
  metrics: z.record(text, z.union([count, text, z.boolean()])).optional(),
  isCallFailure: z.literal(true).optional(),
  media: StoredMedia.optional(),
});

export const StoredGuardrailDecision: z.ZodType<GuardrailDecisionRecord> = z.object({
  guardrail: StoredComponent,
  side: z.enum(GuardrailSide),
  isBlocked: z.boolean(),
  probability: count.optional(),
  isCallFailure: z.literal(true).optional(),
  media: StoredMedia.optional(),
});

/** One `decide` call over a feature set (#1703): its answers with the versions of their features. */
const StoredDecisionRecord = z.object({
  set: text,
  setHash: text,
  model: text,
  answers: z.record(text, z.object({ hash: text, answer: StoredAnswerSchema })),
});

/** One visit of a node (#395 C3). */
export const StoredExecutionStep: z.ZodType<ExecutionStepRecord> = z.object({
  step: StoredStepRecord,
  inputHash: text,
  decision: text.optional(),
  decisions: z.array(StoredDecisionRecord).optional(),
  judgeVerdicts: z.array(StoredJudgeVerdict),
  guardrailDecisions: z.array(StoredGuardrailDecision),
  spend: StoredCostReport,
  startedAt: text,
  endedAt: text,
  error: StoredError.optional(),
  isReplayed: z.literal(true).optional(),
  undoSkipped: z
    .object({
      compensated: StoredStepRecord,
      ...mixedEffectsShape,
    })
    .optional(),
});

/** One tool call (#395); one that gave no output has none in its JSON either (#1923): it is read as `undefined`. */
export const StoredToolCall: z.ZodType<ToolCallRecord> = z
  .object({
    step: StoredStepRecord,
    input: z.unknown(),
    output: z.unknown().optional(),
    status: z.enum(ToolCallStatus),
    error: StoredError.optional(),
    isResultTruncated: z.boolean(),
    startedAt: text,
    endedAt: text,
    remote: z.object({ application: text, executionId: text }).optional(),
  })
  .transform((stored): ToolCallRecord => ({ ...stored, output: stored.output }));

const scopeShape = {
  valueId: text,
  slot: text,
  producer: text,
  elementProducers: z.array(text).optional(),
  variant: text.optional(),
  value: z.unknown(),
  builtFrom: z.array(text),
};

/** A value of the execution's scope. */
export const StoredScopeValue: z.ZodType<ScopeValueRecord> = z.object(scopeShape);

/** A value of the scope that was outdated. */
export const StoredOutdatedValue: z.ZodType<OutdatedValueRecord> = z.object({
  ...scopeShape,
  outdated: z.object({ byValueId: text, reason: z.enum(OutdatedReason) }),
});

/** An undo that ran (#340). */
export const StoredCompensation: z.ZodType<CompensationRecord> = z.object({
  compensated: StoredStepRecord,
  compensator: StoredComponent,
  reason: z.enum(CompensationReason),
  status: z.enum(CompensationStatus),
  error: StoredError.optional(),
  skipped: StoredSkippedUndo.optional(),
  startedAt: text,
  endedAt: text,
});

/** Where a mesh peer's request came from (#398). */
export const StoredOrigin: z.ZodType<ExecutionOrigin> = z.object({
  rootExecutionId: text,
  executionId: text,
  parentExecutionId: text.optional(),
  workflow: z.object({ name: text, version: text }),
  step: z.object({ component: text, idempotencyKey: text, tool: text.optional() }),
  application: text,
  hops: count,
});

/** The workflow of an execution or a child: its name, versions and fingerprint. */
export const StoredWorkflow = z.object({
  name: text,
  version: text,
  startedVersion: text,
  configHash: text,
});
