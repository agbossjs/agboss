import { z } from "zod";
import { usd } from "../units/index.js";
import { CostSource, NO_PROVIDER, type UsageRecord } from "../finops/usage.js";
import { DecisionError } from "../core/error-families/decision-errors.js";
import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionQuestions,
  ScoreAnswer,
} from "./decisions.js";

type ScoreWire = Extract<z.infer<typeof AnswerSchema>, { type: "score" }>;

const Probabilities = z.record(z.string(), z.number().min(0).max(1));

/** One answer as the Decisions API gives it and the execution record keeps it. */
export const AnswerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    choice: z.string(),
    probabilities: Probabilities,
    confidence: z.number(),
  }),
  z.object({ type: z.literal("boolean"), probability: z.number().min(0).max(1) }),
  z.object({
    type: z.literal("score"),
    score: z.number().nonnegative(),
    // what the record keeps: the provider's own answer has neither
    level: z.number().int().nonnegative().optional(),
    levelBy: z.enum(["probabilities", "rounded"]).optional(),
    probabilities: Probabilities,
    legend: z.record(z.string(), z.string()),
    confidence: z.number(),
  }),
]);

const ResponseSchema = z.object({
  model: z.string().optional(),
  answers: z.record(z.string(), z.unknown()),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      // a cost below zero would take spend off the budgets' counters: an invalid answer (#817)
      cost: z.number().nonnegative().optional(),
    })
    .optional(),
});

/** A decision's answers by question id, and what the call cost (under its caller). */
export interface DecisionOutcome {
  readonly answers: Readonly<Record<string, DecisionAnswer>>;
  readonly usage: UsageRecord;
}

/** Who asked, on which model, which questions. */
export interface DecisionAsked {
  readonly caller: string;
  readonly model: string;
  readonly questions: DecisionQuestions;
  /** The provider the call's cascade resolved; a fallback that answered is told by `served`. */
  readonly provider?: string | undefined;
}

/** Why an answer does not fit its question, or undefined when it does. */
function misfit(
  question: DecisionQuestion,
  answer: z.infer<typeof AnswerSchema>,
): string | undefined {
  if (answer.type !== question.type)
    return `a ${answer.type} answer to a ${question.type} question`;
  if (
    answer.type === "choice" &&
    question.type === "choice" &&
    !Object.hasOwn(question.criteria, answer.choice)
  ) {
    return `choice "${answer.choice}" is not one of its options`;
  }
  if (
    answer.type === "score" &&
    question.type === "score" &&
    answer.score > question.criteria.length - 1
  ) {
    return `score ${String(answer.score)} is past its ${String(question.criteria.length)} levels`;
  }
  return undefined;
}

const levelsOf = (question: DecisionQuestion): number =>
  question.type === "score" ? question.criteria.length : 0;

/** A score answer with its `level`: as it was kept, else the argmax of the level probabilities (a tie: the lower), else the rounded score. */
function withLevel(answer: ScoreWire, levels: number): ScoreAnswer {
  const { level, levelBy, ...rest } = answer;
  if (level !== undefined && levelBy !== undefined) return { ...rest, level, levelBy };
  const best = Array.from(
    { length: levels },
    (_, at) => [at, answer.probabilities[String(at)]] as const,
  )
    .filter((entry): entry is readonly [number, number] => entry[1] !== undefined)
    .reduce<readonly [number, number] | undefined>(
      (top, entry) => (top === undefined || entry[1] > top[1] ? entry : top),
      undefined,
    );
  if (best !== undefined) return { ...rest, level: best[0], levelBy: "probabilities" };
  const rounded = Math.min(levels - 1, Math.max(0, Math.round(answer.score)));
  return { ...rest, level: rounded, levelBy: "rounded" };
}

function answerOf(
  id: string,
  question: DecisionQuestion,
  raw: unknown,
  model: string,
): DecisionAnswer {
  const fail = (why: string): DecisionError.InvalidResponse =>
    new DecisionError.InvalidResponse({
      message: `Decisions API (${model}) answer to "${id}": ${why}`,
      details: { model, question: id },
    });
  if (raw === undefined) throw fail("missing");
  const parsed = AnswerSchema.safeParse(raw);
  if (!parsed.success) throw fail(`malformed (${parsed.error.issues[0]?.message ?? "invalid"})`);
  const { data } = parsed;
  const why = misfit(question, data);
  if (why !== undefined) throw fail(why);
  return data.type === "score" ? withLevel(data, levelsOf(question)) : data;
}

/** An answer as the record keeps it: a score's `level` kept, or worked out from the legend's levels when an older record has none. */
export const StoredAnswerSchema: z.ZodType<DecisionAnswer> = AnswerSchema.transform((answer) =>
  answer.type === "score" ? withLevel(answer, Object.keys(answer.legend).length) : answer,
);

/**
 * The Decisions API's response, validated against the questions asked: every question answered
 * with its own type, a choice among its options, a score within its levels. Anything else is a
 * `DecisionError.InvalidResponse` (`model.decision.invalid-response`). The cost is `usage.cost`.
 */
export function readDecision(raw: unknown, asked: DecisionAsked): DecisionOutcome {
  const parsed = ResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DecisionError.InvalidResponse({
      message: `Decisions API (${asked.model}): malformed response`,
      details: { model: asked.model },
    });
  }
  const { answers, usage, model } = parsed.data;
  const result = Object.fromEntries(
    Object.entries(asked.questions).map(([id, question]) => [
      id,
      answerOf(id, question, answers[id], asked.model),
    ]),
  );
  return {
    answers: result,
    usage: {
      caller: asked.caller,
      model: model ?? asked.model,
      provider: asked.provider ?? NO_PROVIDER,
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: usd(usage?.cost ?? 0),
      costSource: CostSource.Api,
    },
  };
}
