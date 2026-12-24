import { PiiError } from "../../../core/error-families/limit-errors.js";
import type { ModelReadingMask } from "../../../pii/model-boundary.js";
import type { RouterModel } from "../../../config/types.js";
import type { UsageRecord } from "../../../finops/usage.js";
import {
  ARBITER_ANSWER_DESCRIPTION,
  ARBITER_ANSWER_TOOL,
  ARBITER_QUESTION,
  ARBITER_SYSTEM,
  arbiterAnswerHeading,
} from "../../../prompts/arbiter.js";
import {
  createYesNoDecider,
  type DecisionVoice,
  type LaunchDeciderDeps,
} from "./launch-decider.js";

/**
 * A declarative model arbiter's call (#279): one yes/no decision per arriving answer, on the
 * arbiter's own model — a decision model (`Decision.boolean` with the target's criterion) or a chat
 * model (one answer tool) — under the cost caller `arbiter:<name>`, the arbiter's `prompt` as its
 * instructions. The answer counts when P(yes) > 0.5. A failed call or an unreadable answer is a
 * failure, never a rejection. (The injectable arbiter model of a code arbiter is `arbiter-call.ts`.)
 */

/** One answer to judge: the criterion of its target and the answer as JSON. */
export interface ArbiterQuestion {
  readonly target: string;
  readonly criterion: string;
  readonly instructions: string;
  readonly answer: unknown;
}

/** What the model said: whether the answer counts, P(yes), what it cost — or why it said nothing. */
export type ArbiterVerdict =
  | {
      readonly kind: "judged";
      readonly passed: boolean;
      readonly probability: number;
      readonly usage: readonly UsageRecord[];
    }
  | {
      readonly kind: "failed";
      readonly reason: string;
      readonly cause?: unknown;
      readonly usage: readonly UsageRecord[];
    };

/** A declarative model arbiter on its model (not the injectable arbiter model of #1283). */
export interface DeclarativeArbiterModel {
  /** `reading`: the answering agent's PII policies (#708) — the model reads the answer masked. */
  readonly judge: (
    question: ArbiterQuestion,
    reading?: ModelReadingMask,
  ) => Promise<ArbiterVerdict>;
}

/** The cost caller of an arbiter, also its script key in tests. */
export const arbiterCaller = (name: string): string => `arbiter:${name}`;

const voiceOf = (name: string): DecisionVoice => ({
  caller: arbiterCaller(name),
  user: { kind: "arbiter", arbiter: name },
  system: ARBITER_SYSTEM,
  tool: { name: ARBITER_ANSWER_TOOL, description: ARBITER_ANSWER_DESCRIPTION },
});

const inputOf = (question: ArbiterQuestion): string =>
  `${arbiterAnswerHeading(question.target)}\n${JSON.stringify(question.answer, null, 2)}`;

/** What a model arbiter's model reads of a question (#708): masked by the reading, if any. */
interface ReadQuestion {
  readonly input: string;
  readonly instructions: string;
  readonly criterion: string;
  readonly usage: readonly UsageRecord[];
}

async function readQuestion(
  question: ArbiterQuestion,
  reading: ModelReadingMask | undefined,
): Promise<ReadQuestion> {
  const texts = [inputOf(question), question.instructions, question.criterion];
  if (reading === undefined)
    return {
      input: texts[0] ?? "",
      instructions: question.instructions,
      criterion: question.criterion,
      usage: [],
    };
  const read = await reading(texts);
  const [input = "", instructions = "", criterion = ""] = read.texts;
  return { input, instructions, criterion, usage: read.usage };
}

/** A reading the policies refused or could not make: the judging failed, with what the reading cost. */
function refusedReading(cause: unknown): Extract<ArbiterVerdict, { kind: "failed" }> {
  if (!(cause instanceof PiiError)) throw cause;
  return { kind: "failed", reason: cause.message, cause, usage: cause.usage };
}

/** The declarative model arbiter `name` on its model. */
export function createArbiterModel(
  name: string,
  model: RouterModel,
  deps: LaunchDeciderDeps,
): DeclarativeArbiterModel {
  const decider = createYesNoDecider(voiceOf(name), model, deps);
  return {
    judge: async (question, reading) => {
      const read = await readQuestion(question, reading).catch(refusedReading);
      if ("kind" in read) return read;
      const outcome = await decider.decide({
        input: read.input,
        instructions: read.instructions,
        questions: [{ target: ARBITER_QUESTION, prompt: read.criterion }],
      });
      const usage = [...read.usage, ...(outcome.usage === undefined ? [] : [outcome.usage])];
      if (outcome.kind === "failed") {
        const { reason, cause } = outcome;
        return { kind: "failed", reason, ...(cause === undefined ? {} : { cause }), usage };
      }
      const probability = outcome.probabilities[ARBITER_QUESTION] ?? 0;
      const passed = outcome.launched.includes(ARBITER_QUESTION);
      return { kind: "judged", passed, probability, usage };
    },
  };
}
