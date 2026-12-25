import { z } from "zod";
import { ms } from "../units/index.js";
import { ExperimentInvalidError } from "./errors.js";
import type { ExperimentQuery } from "./record.js";
import {
  ExperimentMode,
  PromotionMode,
  type CreateExperimentInput,
  type ExperimentVariantSpec,
} from "./types.js";

/** The shape of what an experiment is created and changed with (#1665): every object is closed, for a misspelt guardrail or cap would guard nothing and say nothing. */

const MAX_TEXT_LENGTH = 200;
const MAX_DURATION_MS = 100 * 365 * 86_400_000;
const boundedText = z
  .string()
  .max(MAX_TEXT_LENGTH)
  .regex(/^[^\p{Cc}]*$/u, "must not contain control characters");
const text = boundedText.optional();
const amount = z.number().nonnegative().optional();
const share = z.number().min(0).max(1).optional();
const count = z.number().int().nonnegative().optional();
const atLeastOne = z.number().int().positive().optional();
/** Milliseconds, as `minutes(5)` gives them, bounded so `now + ttl` never overflows `Date`. */
const span = z.number().nonnegative().max(MAX_DURATION_MS).transform(ms).optional();
/** A weight of any number: the ring's own rules refuse one that is no whole slot, NaN too, under their own code. */
const weight = z.custom<number>((value) => typeof value === "number", "expected a number");
const target = { profile: text, buildId: text };

const Variant = z.strictObject({
  variantId: boundedText,
  ...target,
  weightBps: weight,
  stepsBps: z.array(weight).optional(),
  maxSpendUsd: amount,
});

const Guardrails = z.strictObject({
  maxSpendUsdPerVariant: amount,
  guardrailMinRuns: atLeastOne,
  maxHoldCount: count,
  maxErrorRateDelta: share,
  grossErrorRateDelta: share,
  maxFailedRunRate: share,
  maxSpinRateDelta: share,
  maxGuardrailBlockDelta: share,
  maxStalledPauseDelta: share,
  maxP95ExecutionLatencyFactor: z.number().positive().optional(),
  targetBuildOfflineGrace: span,
});

const Criteria = z.strictObject({
  minRunsPerVariant: atLeastOne,
  minObservationWindow: span,
  maturityLag: span,
  objective: z.enum(["pareto", "quality", "cost", "latency"]).optional(),
  nonInferiorityMargin: share,
  maxCostIncreaseRatio: amount,
});

const Input = z.strictObject({
  name: boundedText,
  workflow: boundedText,
  tenantScope: boundedText,
  mode: z.enum(ExperimentMode),
  stickyBy: z.enum(["thread", "owner", "tenant", "execution"]).optional(),
  control: z.strictObject(target),
  variants: z.array(Variant),
  promotionMode: z.enum(PromotionMode).optional(),
  maxConcurrentShadows: atLeastOne,
  shadowQueueTtl: span,
  maxDuration: span,
  guardrails: Guardrails.optional(),
  criteria: Criteria.optional(),
  ttl: span,
});

const Change = z.strictObject({
  weights: z.record(z.string(), weight).optional(),
  addVariants: z.array(Variant).optional(),
});

/** New weights by variant id, and variants to add. */
export interface ExperimentReweight {
  readonly weights?: Readonly<Record<string, number>> | undefined;
  readonly addVariants?: readonly ExperimentVariantSpec[] | undefined;
}

/** `value` as `schema` has it; `experiment.invalid`, naming each field and what is wrong with it (never its value), when it is not. */
function parsedAs<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map(
    ({ path, message }) => `${path.length === 0 ? "the input" : path.join(".")}: ${message}`,
  );
  throw new ExperimentInvalidError({ message: `[experiment.invalid] ${problems.join("; ")}` });
}

/** `value` as the input an experiment is created with. */
export const parsedInput = (value: unknown): CreateExperimentInput => parsedAs(Input, value);

/** `value` as a change of an experiment's weights and variants. */
export const parsedChange = (value: unknown): ExperimentReweight => parsedAs(Change, value);

const Query = z.strictObject({
  workflow: text,
  tenantId: text,
  statuses: z.array(z.enum(["active", "promoted", "aborted", "completed"])).optional(),
  after: z.object({ createdAt: z.date(), experimentId: z.string() }).optional(),
  limit: z.number().int().positive(),
});

/** `value` as a listing's query: a misspelt filter would list every experiment. */
export const parsedQuery = (value: unknown): ExperimentQuery => parsedAs(Query, value);
