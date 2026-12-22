/**
 * #1703 Lane B — `model.decide({ state, features })`: one decision over a feature set, in a tool (the
 * injected `DecisionModel`, AC6) and in a judge's model (AC6); exactly one of `questions` and `features`
 * (AC1); each answer kept with its feature's version in the execution record (AC2); no framework limit on
 * how many features one call carries.
 */
import { describe, expect, it } from "vitest";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { DecisionModel, Decision, Tool } from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { ModelKind } from "../../src/llm/decision-errors.js";
import type { DecisionOutcome } from "../../src/llm/decision-response.js";
import type { DecisionAnswer } from "../../src/llm/decisions.js";
import { defineFeatures } from "../../src/llm/features/feature-set.js";
import { meteredModel } from "../../src/graph/agent-loop/judge-model.js";
import { CostSource, type UsageRecord } from "../../src/finops/usage.js";
import { usd } from "../../src/units/index.js";
import { ScriptedChatModel, type Reply } from "../fakes/scripted-model.js";
import { toolWorkflowOf } from "../fixtures/test-flow/star.workflow.js";
import { fakeDeps, runText } from "../helpers.js";
import { memo } from "../helpers/memo.js";

const makeFeatures = () =>
  defineFeatures({
    group: "tone",
    features: {
      angry: Decision.boolean("Is the customer angry?"),
      topic: Decision.choice("What is it about?", { billing: "money", tech: null }),
    },
  });
const features = memo(makeFeatures);

/** A set of 150 features: one call, nothing chunked. */
const makeMany = () =>
  defineFeatures({
    features: Object.fromEntries(
      Array.from({ length: 150 }, (_, at) => [
        `f${String(at)}`,
        Decision.boolean(`Is ${String(at)} true?`),
      ]),
    ),
  });
const many = memo(makeMany);

const answerFor = (question: { readonly type: string }): DecisionAnswer =>
  question.type === "boolean"
    ? { type: "boolean", probability: 0.75 }
    : {
        type: "choice",
        choice: "billing",
        probabilities: { billing: 0.9, tech: 0.1 },
        confidence: 0.9,
      };

/** What each Decisions API call was asked, and what the paid tool got back. */
const asked: { questions: Record<string, { type: string }>; state: unknown }[] = [];
let got: unknown;

const decisionsApi = (request: {
  readonly state: unknown;
  readonly questions: Record<string, { readonly type: string }>;
}) => {
  asked.push({ state: request.state, questions: { ...request.questions } });
  return Promise.resolve({
    model: "typesafe/jev-test",
    answers: Object.fromEntries(
      Object.entries(request.questions).map(([id, question]) => [id, answerFor(question)]),
    ),
    usage: { cost: 0.01 },
  });
};

class Query {
  @Text({ prompt: "what to look for", default: "" })
  query!: string;
}

class Answer {
  @Text()
  text!: string;
}

/** A tool that asks its decision model what the test tells it to (`ask`). */
const ask: { run: (model: DecisionModel) => Promise<unknown> } = { run: () => Promise.resolve() };

@Tool({
  maxModelCalls: 4,
  name: "feature-tool",
  description: "Asks a decision over a feature set",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: Query,
  output: Answer,
  deps: [DecisionModel],
})
class FeatureTool {
  constructor(private readonly decisions: DecisionModel) {}

  async execute(_input: Query): Promise<Answer> {
    got = await ask.run(this.decisions);
    return { text: "done" };
  }
}

const call: Reply = [{ tool: "feature-tool", args: { query: "q" } }];

async function runTool(run: (model: DecisionModel) => Promise<unknown>, declared = true) {
  asked.length = 0;
  got = undefined;
  ask.run = run;
  const model = new ScriptedChatModel([call, "ok"]);
  const deps = await fakeDeps(
    {},
    {
      workflow: toolWorkflowOf({
        tools: [FeatureTool],
        maxToolCalls: 3,
        features: declared ? [features(), many()] : [],
      }),
      jevClient: decisionsApi,
      chatModel: (settings) =>
        settings.model === "test/alpha" ? model : new FakeListChatModel({ responses: [] }),
    },
  );
  return runText("go", deps);
}

describe("#1703 AC6: a component with a decision model asks a feature set", () => {
  it("AC6: a tool's DecisionModel takes `features`: one call, the set's questions, answers typed by id", async () => {
    await runTool((model) => model.decide({ state: "hello", features: features() }));

    expect(asked).toHaveLength(1);
    expect(Object.keys(asked[0]?.questions ?? {})).toEqual(["angry", "topic"]);
    expect(got).toMatchObject({ angry: { probability: 0.75 }, topic: { choice: "billing" } });
  });

  it("AC4: a pick asks only its features", async () => {
    await runTool((model) =>
      model.decide({ state: "hello", features: features().pick({ ids: ["topic"] }) }),
    );

    expect(Object.keys(asked[0]?.questions ?? {})).toEqual(["topic"]);
  });

  it("AC1: `questions` and `features` together, or neither, is a validation error", async () => {
    const both = { state: "x", features: features(), questions: { q: Decision.boolean("?") } };
    await runTool((model) =>
      // @ts-expect-error -- a decision takes one of the two
      model.decide(both).catch((error: unknown) => error),
    );
    expect(String(got)).toMatch(/\[feature-set\.questions-xor-features()\]/u);
    expect(asked).toHaveLength(0);

    await runTool((model) =>
      // @ts-expect-error -- a decision takes one of the two
      model.decide({ state: "x" }).catch((error: unknown) => error),
    );
    expect(String(got)).toMatch(/\[feature-set\.questions-xor-features()\]/u);
  });

  it("AC1: a pick that found no feature is a decision with no question", async () => {
    await runTool((model) =>
      model
        .decide({ state: "x", features: features().pick({ groups: ["none"] }) })
        .catch((error: unknown) => error),
    );
    expect(String(got)).toMatch(/at least one question/u);
    expect(asked).toHaveLength(0);
  });

  it("AC6/AC2: a tool asks a set its workflow does not declare: [feature-set.not-declared], no request made", async () => {
    await runTool(
      (model) =>
        model.decide({ state: "x", features: features() }).catch((error: unknown) => error),
      false,
    );

    expect(String(got)).toMatch(/\[feature-set\.not-declared\]/u);
    expect(asked).toHaveLength(0);
  });

  it("AC2: ad hoc questions record no feature versions", async () => {
    const result = await runTool((model) =>
      model.decide({ state: "x", questions: { q: Decision.boolean("?") } }),
    );
    expect(result.cost.trace.some((one) => "decision" in one)).toBe(false);
  });

  it("AC3/AC6: a set of 150 features goes in one call, not chunked", async () => {
    await runTool((model) => model.decide({ state: "x", features: many() }));

    expect(asked).toHaveLength(1);
    expect(Object.keys(asked[0]?.questions ?? {})).toHaveLength(150);
  });
});

describe("#1703 AC6: a judge's decision model asks a feature set", () => {
  const outcome: DecisionOutcome = {
    answers: {
      angry: { type: "boolean", probability: 0.1 },
      topic: { type: "choice", choice: "tech", probabilities: { tech: 1 }, confidence: 1 },
    },
    usage: {
      caller: "judge:tone-judge",
      model: "typesafe/jev-test",
      provider: "p",
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: usd(0),
      costSource: CostSource.Api,
    },
  };

  const request = (spent: UsageRecord[]) => {
    const seen: unknown[] = [];
    const judge = {
      name: "tone-judge",
      binding: {
        kind: ModelKind.Decisions as const,
        model: "typesafe/jev-test",
        decide: (sent: unknown) => {
          seen.push(sent);
          return Promise.resolve(outcome);
        },
      },
    };
    return { seen, model: meteredModel(judge, spent) };
  };

  it("AC6: `features` reach the gateway as its questions with their versions, and the answers keep them", async () => {
    const spent: UsageRecord[] = [];
    const { seen, model } = request(spent);

    const answers = await model.decide({ state: "hi", features: features() });

    expect(answers.angry.probability).toBe(0.1);
    expect(seen).toEqual([
      {
        state: "hi",
        questions: features().questions,
        featureSet: {
          name: undefined,
          hash: features().hash,
          origin: features().origin,
          hashes: features().hashes,
        },
      },
    ]);
    expect(spent[0]?.decision?.answers.topic?.hash).toBe(features().hashes.topic);
    expect(spent[0]?.decision?.answers.angry?.answer).toEqual({
      type: "boolean",
      probability: 0.1,
    });
    expect(spent[0]?.decision?.setHash).toBe(features().hash);
  });

  it("AC1: both or neither is a validation error before any call", async () => {
    const { seen, model } = request([]);
    // @ts-expect-error -- a decision takes one of the two
    await expect(model.decide({ state: "x" })).rejects.toThrow(/questions-xor-features()/u);
    expect(seen).toHaveLength(0);
  });
});
