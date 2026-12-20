/**
 * #1703: the entry of a decision over a feature set — `questions` or `features`, never both nor neither; the set
 * as the Decisions API gets it with its versions kept aside; what the masking never saw put back; the answers
 * kept with the version of their features.
 */
import { describe, expect, it } from "vitest";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { CostSource, ZERO_USAGE } from "../../src/finops/usage.js";
import type { DecisionOutcome } from "../../src/llm/decision-response.js";
import { Decision, type DecisionAnswer } from "../../src/llm/decisions.js";
import {
  featuresKept,
  questionsOf,
  withFeatureAnswers,
} from "../../src/llm/features/feature-request.js";
import { defineFeatures } from "../../src/llm/features/feature-set.js";
import { usd } from "../../src/units/index.js";
import { memo } from "../helpers/memo.js";

const makeNamed = () => defineFeatures({ name: "tone", features: { a: Decision.boolean("a?") } });
const named = memo(makeNamed);
const makeUnnamed = () => defineFeatures({ features: { b: Decision.boolean("b?") } });
const unnamed = memo(makeUnnamed);
const ad = { q: Decision.boolean("?") };

const answer: DecisionAnswer = { type: "boolean", probability: 0.5 };
const outcome: DecisionOutcome = {
  answers: { a: answer },
  usage: {
    caller: "judge:j",
    model: "served-model",
    provider: "p",
    ...ZERO_USAGE,
    costUsd: usd(0),
    costSource: CostSource.Api,
  },
};

describe("#1703 AC1: questionsOf", () => {
  it("AC1: ad hoc questions go as they are, with nothing of a set", () => {
    expect(questionsOf({ state: "s", questions: ad })).toEqual({ state: "s", questions: ad });
  });

  it("AC1: a set goes as its questions with its name, versions and origin", () => {
    expect(questionsOf({ state: "s", features: named() })).toEqual({
      state: "s",
      questions: named().questions,
      featureSet: {
        name: "tone",
        hash: named().hash,
        origin: named().origin,
        hashes: named().hashes,
      },
    });
  });

  it.each([
    ["neither", () => ({ state: "s" })],
    ["both", () => ({ state: "s", questions: ad, features: named() })],
  ])("AC1: %s is [feature-set.questions-xor-features], an InvalidRequest", (_name, request) => {
    const failure = (): unknown => questionsOf(request() as never);

    expect(failure).toThrow(DecisionError.InvalidRequest);
    expect(failure).toThrow(
      "[feature-set.questions-xor-features] a decision takes exactly one of questions or features",
    );
  });

  it("AC1: features that are no FeatureSet are [feature-set.not-a-set]", () => {
    const failure = (): unknown =>
      questionsOf({ state: "s", features: { questions: {} } } as never);

    expect(failure).toThrow(DecisionError.InvalidRequest);
    expect(failure).toThrow(
      "[feature-set.not-a-set] features is a FeatureSet: defineFeatures({ features })",
    );
  });
});

describe("#1703 AC2: featuresKept and withFeatureAnswers", () => {
  it("AC2: what the model read gets the set back; a request of no set stays as it was read", () => {
    const resolved = questionsOf({ state: "s", features: named() });
    const read = { state: "masked", questions: named().questions };

    expect(featuresKept(read, resolved)).toEqual({ ...read, featureSet: resolved.featureSet });
    expect(featuresKept(read, { state: "s", questions: ad })).toBe(read);
  });

  it("AC2: the decision is the set's name, version, the model that answered and each answer with its feature's version", () => {
    const answered = withFeatureAnswers(outcome, questionsOf({ state: "s", features: named() }));

    expect(answered.usage.decision).toEqual({
      set: "tone",
      setHash: named().hash,
      model: "served-model",
      answers: { a: { hash: named().hashes.a, answer: outcome.answers.a } },
    });
    expect(answered.answers).toBe(outcome.answers);
  });

  it("AC2: a set with no name is called set: and the first 12 characters of its version", () => {
    const own = { ...outcome, answers: { b: answer } };
    const answered = withFeatureAnswers(own, questionsOf({ state: "s", features: unnamed() }));

    expect(answered.usage.decision?.set).toBe(`set:${unnamed().hash.slice(0, 12)}`);
    expect(answered.usage.decision?.set).toHaveLength(16);
  });

  it("AC2: an answer to a feature the set has not is a defect, named", () => {
    const ghost = { ...outcome, answers: { ghost: answer } };

    expect(() => withFeatureAnswers(ghost, questionsOf({ state: "s", features: named() }))).toThrow(
      "unreachable: an answered feature has its version",
    );
  });

  it("AC2: a decision of ad hoc questions keeps no decision", () => {
    expect(withFeatureAnswers(outcome, questionsOf({ state: "s", questions: ad }))).toBe(outcome);
  });
});
