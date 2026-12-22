/**
 * #1703 AC1/AC4: the answers of a feature set are typed from its catalog; a pick by ids narrows them, a pick
 * by groups or tags may leave any out; `decide` takes `questions` or `features`, never both.
 */
import { expectTypeOf, test } from "vitest";
import type { DecisionModel } from "../../src/components/decision-model.js";
import {
  Decision,
  type BooleanAnswer,
  type ChoiceAnswer,
  type ScoreAnswer,
} from "../../src/llm/decisions.js";
import type { AnswersOfRequest } from "../../src/llm/features/feature-request.js";
import { defineFeatures, joinFeatures } from "../../src/llm/features/feature-set.js";

const tone = defineFeatures({
  group: "tone",
  features: {
    angry: Decision.boolean("Is the customer angry?"),
    topic: Decision.choice("What is it about?", { billing: "money", tech: null }),
    urgency: Decision.score("How urgent?", ["none", "low", "high"]),
  },
});
const intent = defineFeatures({ features: { refund: Decision.boolean("Does it ask a refund?") } });

test("AC1: answers are typed from the catalog, by id", () => {
  type Answers = AnswersOfRequest<{ readonly state: string; readonly features: typeof tone }>;
  expectTypeOf<Answers["angry"]>().toEqualTypeOf<BooleanAnswer>();
  expectTypeOf<Answers["topic"]>().toEqualTypeOf<ChoiceAnswer<"billing" | "tech">>();
  expectTypeOf<Answers["urgency"]>().toEqualTypeOf<ScoreAnswer>();
});

test("AC4: a pick by ids is typed by them; one by groups or tags may leave any out", () => {
  const part = tone.pick({ ids: ["angry"] });
  type Part = AnswersOfRequest<{ readonly state: string; readonly features: typeof part }>;
  expectTypeOf<keyof Part>().toEqualTypeOf<"angry">();

  const some = tone.pick({ groups: ["tone"] });
  type Some = AnswersOfRequest<{ readonly state: string; readonly features: typeof some }>;
  expectTypeOf<Some["angry"]>().toEqualTypeOf<BooleanAnswer | undefined>();
});

test("AC1: joined sets answer every id of them", () => {
  const all = joinFeatures(tone, intent);
  type All = AnswersOfRequest<{ readonly state: string; readonly features: typeof all }>;
  expectTypeOf<All["refund"]>().toEqualTypeOf<BooleanAnswer>();
  expectTypeOf<All["topic"]>().toEqualTypeOf<ChoiceAnswer<"billing" | "tech">>();
});

test("AC1: decide takes questions or features, typed answers each; both is a type error", async () => {
  const model = {} as DecisionModel;
  const byFeatures = await model.decide({ state: "x", features: tone });
  expectTypeOf(byFeatures.angry).toEqualTypeOf<BooleanAnswer>();
  const byQuestions = await model.decide({ state: "x", questions: { q: Decision.boolean("?") } });
  expectTypeOf(byQuestions.q).toEqualTypeOf<BooleanAnswer>();
  // @ts-expect-error -- a decision takes one of the two
  await model.decide({ state: "x", features: tone, questions: { q: Decision.boolean("?") } });
});
