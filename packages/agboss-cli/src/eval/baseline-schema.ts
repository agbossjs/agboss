import { z } from "zod";
import {
  EvalCascade,
  EvalRunMode,
  EvalStopReason,
  EvalTier,
  type EvalModelUse,
} from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import {
  EVAL_BASELINE_KIND,
  EVAL_BASELINE_SCHEMA_VERSION,
  type CompactEvalBaseline,
} from "./baseline-compact.js";

/** The reader of a compact baseline (#864): every field, so a hand-edited or newer file fails closed, naming where. */

const count = z.number().int().nonnegative();
const outcome = z.union([z.boolean(), z.literal("unknown")]);
const money = z
  .number()
  .nonnegative()
  .transform((value) => usd(value));

const metrics = z.looseObject({
  usd: z.number(),
  tokens: z.number(),
  latencyMs: z.number().optional(),
  retryRate: z.number(),
});

const nodeFigures = z.looseObject({
  visits: count,
  replayed: count,
  usd: z.number().nonnegative(),
  tokens: count,
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  latencyMs: z.number().nonnegative().optional(),
  retries: count.optional(),
  judgeRetries: count.optional(),
  assertions: z.record(z.string(), count),
});

const caseSchema = z.looseObject({
  caseId: z.string(),
  caseHash: z.string(),
  tier: z.enum(EvalTier),
  cohorts: z.array(z.string()),
  isInvariant: z.boolean().optional(),
  planned: count,
  executed: count,
  passed: count,
  failed: count,
  skipped: count,
  stopReason: z.enum(EvalStopReason).optional(),
  passAtK: outcome,
  passHatK: outcome,
  flaky: z.boolean(),
  avgSpendUsd: z.number(),
  metrics: metrics.optional(),
  verdictSummary: z.string(),
  nodes: z.record(z.string(), nodeFigures).optional(),
  branches: z.array(z.string()).optional(),
});

const component = z.looseObject({ name: z.string(), version: z.string() });

const isText = (value: unknown, key: string): boolean =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, key) === "string";

/** A model a section ran on: its component, kind, model and provider are texts. */
const modelUse = z.custom<EvalModelUse>((value) =>
  ["component", "kind", "model", "provider"].every((key) => isText(value, key)),
);

const summary = z.looseObject({
  cases: count,
  passAtK: count,
  passAtKUnknown: count,
  plannedRuns: count,
  executedRuns: count,
  skippedRuns: count,
  passHatK: count,
  passHatKUnknown: count,
  unstable: count,
  judgeCalls: count,
  skippedByCascade: count,
});

const section = z.looseObject({
  surfaces: z.record(z.string(), z.string()),
  runtime: z
    .looseObject({
      coreVersion: z.string().optional(),
      lockfileDigest: z.string().optional(),
      projectPolicy: z.string().optional(),
      applicationDigest: z.string().optional(),
      features: z.record(z.string(), z.string()).optional(),
      targetDigest: z.string().optional(),
    })
    .optional(),
  pendingRescore: z.literal(true).optional(),
  workflow: component,
  start: z.string(),
  configHash: z.string(),
  runs: z.number().int().positive(),
  mode: z.enum(EvalRunMode),
  cascade: z.enum(EvalCascade),
  summary,
  spend: z.looseObject({ executionUsd: money, judgeUsd: money, totalUsd: money }),
  profile: z.string().optional(),
  models: z.array(modelUse).optional(),
  judges: z.array(modelUse).optional(),
  anchor: z.record(z.string(), metrics),
  waivers: z.array(z.looseObject({ recordId: z.string(), expiresAt: z.string() })).optional(),
  cases: z.array(caseSchema),
});

/** What is wrong with a baseline that does not read: each field that is not what it holds, by its path, in the reader's words. */
export const issueTextOf = (error: z.ZodError): string =>
  error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");

/** The compact baseline in a parsed file; the first thing wrong with it otherwise. */
export const compactBaselineSchema: z.ZodType<CompactEvalBaseline> = z.looseObject({
  kind: z.literal(EVAL_BASELINE_KIND),
  schemaVersion: z.literal(EVAL_BASELINE_SCHEMA_VERSION),
  suite: z.string(),
  application: z.string(),
  target: z
    .custom<NonNullable<CompactEvalBaseline["target"]>>(
      (value) =>
        isText(value, "name") &&
        ["agent", "router"].includes(String(Reflect.get(Object(value), "kind"))),
    )
    .optional(),
  sections: z.looseObject({ core: section.optional(), full: section.optional() }),
});
