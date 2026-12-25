import { z } from "zod";
import { StoredInstant } from "../infrastructure/stored-step.js";
import { ms } from "../units/index.js";
import { ExperimentMode, PromotionMode } from "./types.js";

/** A stored duration, read back as the unit the record has it in. */
const duration = z.number().transform(ms);
const number = z.number().optional();
const text = z.string().optional();

const Variant = z.object({
  variantId: z.string(),
  profile: text,
  buildId: text,
  weightBps: z.number(),
  stepsBps: z.array(z.number()).optional(),
  maxSpendUsd: number,
  status: z.enum([
    "active",
    "ready-to-promote",
    "promoted",
    "aborted-by-guardrail",
    "aborted-by-operator",
  ]),
  weightedAt: StoredInstant.optional(),
});

const Guardrails = z.object({
  maxSpendUsdPerVariant: number,
  guardrailMinRuns: number,
  maxHoldCount: number,
  maxErrorRateDelta: number,
  grossErrorRateDelta: number,
  maxFailedRunRate: number,
  maxSpinRateDelta: number,
  maxGuardrailBlockDelta: number,
  maxStalledPauseDelta: number,
  maxP95ExecutionLatencyFactor: number,
  targetBuildOfflineGrace: duration.optional(),
});

const Criteria = z.object({
  minRunsPerVariant: number,
  minObservationWindow: duration.optional(),
  maturityLag: duration.optional(),
  objective: z.enum(["pareto", "quality", "cost", "latency"]).optional(),
  nonInferiorityMargin: number,
  maxCostIncreaseRatio: number,
});

/** The JSON an experiment is kept as, and the record it reads back as (times as `toISOString` wrote them). */
export const ExperimentDoc = z.object({
  experimentId: z.string(),
  name: z.string(),
  workflow: z.string(),
  tenantScope: z.string(),
  mode: z.enum(ExperimentMode),
  stickyBy: z.enum(["thread", "owner", "tenant", "execution"]),
  control: z.object({ profile: text, buildId: text }),
  variants: z.array(Variant),
  promotionMode: z.enum(PromotionMode).optional(),
  maxConcurrentShadows: number,
  shadowQueueTtl: duration.optional(),
  maxDuration: duration.optional(),
  ttl: duration.optional(),
  guardrails: Guardrails.optional(),
  criteria: Criteria.optional(),
  salt: z.string(),
  slotMap: z.array(z.string()),
  status: z.enum(["active", "promoted", "aborted", "completed"]),
  version: z.number(),
  createdAt: StoredInstant,
  updatedAt: StoredInstant,
  endedAt: StoredInstant.optional(),
  expiresAt: StoredInstant.optional(),
});
