/**
 * #1457 (shard `flow-shape`): the family of a model id, a served model's endpoint, what counts as a judge, the agents of a
 * graph and the zero-retries message — the parts of `judge-family.ts` the cases of `judge-family.test.ts` leave open.
 */
import { describe, expect, it } from "vitest";
import {
  Agent,
  Judge,
  JudgeChatModel,
  JudgeVerdict,
  env,
  inline,
  type JudgeHandler,
} from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { checkWorkflow } from "../../src/flow/analyse/analyse.js";
import {
  agentsOf,
  modelFamilyOf,
  sameFamilyWarnings,
} from "../../src/flow/analyse/rules/judge-family.js";
import { walkFlow } from "../../src/flow/analyse/walk.js";
import {
  ModelProvider,
  OpenAiCompatibleDriver,
  type ModelProviderHandler,
  type ModelProviderResponse,
} from "../../src/models/index.js";
import { minutes, seconds, days } from "../../src/units/index.js";
import {
  FamilyReply,
  FamilyTaskStart,
  JudgelessAgent,
  NoRetryAgent,
  ZeroRetryAgent,
} from "./fixtures/judge-family.workflow.js";
import { onStart } from "../helpers/flow.js";
import { Workflow, Ttl } from "../../src/index.js";

const passes = (): Promise<JudgeVerdict> => Promise.resolve(JudgeVerdict.passed());

const driver = (baseUrl: string | ReturnType<typeof env>, name: string) =>
  ({
    name,
    driver: OpenAiCompatibleDriver({ baseUrl: baseUrl }),
    model: "shared-model",
    timeout: seconds(5),
    maxStreamDuration: minutes(5),
  }) as const;

@ModelProvider(driver("http://same.test/v1", "same-a-provider"))
class SameA {}

@ModelProvider({ ...driver("http://same.test/v1", "same-b-provider"), model: "another-model" })
class SameUrlOtherModel {}

@ModelProvider(driver(env("JF_URL_A", { default: "http://a.test" }), "env-a-provider"))
class EnvA {}

@ModelProvider(driver(env("JF_URL_A", { default: "http://a.test" }), "env-a2-provider"))
class EnvA2 {}

@ModelProvider(driver(env("JF_URL_B", { default: "http://b.test" }), "env-b-provider"))
class EnvB {}

@ModelProvider({
  name: "transport-a-provider",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  model: "shared-model",
})
class TransportA implements ModelProviderHandler {
  complete(): Promise<ModelProviderResponse> {
    return Promise.reject(new Error("not called"));
  }
}

@ModelProvider({
  name: "transport-b-provider",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  model: "shared-model",
})
class TransportB implements ModelProviderHandler {
  complete(): Promise<ModelProviderResponse> {
    return Promise.reject(new Error("not called"));
  }
}

const judgeOf = (name: string, modelProvider: new () => unknown) => {
  @Judge({
    maxModelCalls: 4,
    name,
    modelProvider: modelProvider,
    output: PlainTextDto,
    deps: [JudgeChatModel],
  })
  class ProviderJudge implements JudgeHandler<PlainTextDto> {
    judge = passes;
  }
  return ProviderJudge;
};

const codes = (judge: new () => unknown, provider: new () => unknown) =>
  sameFamilyWarnings(
    judge as never,
    [{ name: "w", model: undefined, modelProvider: provider }],
    "",
  ).map(({ code }) => code);

describe("#1457 the family of a model id is its vendor, at the start of the id", () => {
  it.each([
    "xgpt-6",
    "xo1",
    "xclaude-5",
    "xgemini-3",
    "xdeepseek-4",
    "xqwen3",
    "xllama-4",
    "xmistral-l",
    "xcodestral",
    "xgrok-5",
  ])("%s is of no family", (model) => {
    expect(modelFamilyOf(model)).toBeUndefined();
    expect(modelFamilyOf(`${model}/some-model`)).toBe(model);
  });

  it("a vendor prefix that is itself a bare id of a family is that family", () => {
    expect(modelFamilyOf("gpt-6/some-model")).toBe("openai");
    expect(modelFamilyOf("claude-x/some-model")).toBe("anthropic");
  });
});

describe("#1457 an endpoint of no known vendor makes one family only with the same model", () => {
  it("the same endpoint and the same model is one family; another model on it is not", () => {
    const judge = judgeOf("same-url-judge", SameA);

    expect(codes(judge, SameA)).toEqual(["judge.same-model-family"]);
    expect(codes(judge, SameUrlOtherModel)).toEqual([]);
  });

  it("an endpoint from the environment is its variable: the same variable is one, another is not", () => {
    const judge = judgeOf("env-judge", EnvA);

    expect(codes(judge, EnvA2)).toEqual(["judge.same-model-family"]);
    expect(codes(judge, EnvB)).toEqual([]);
  });

  it("a provider with no endpoint (a transport) never makes one", () => {
    const judge = judgeOf("transport-judge", TransportA);

    expect(codes(judge, TransportB)).toEqual([]);
  });

  it("an agent's provider that is not a provider, or none, serves its own model", () => {
    const judge = judgeOf("plain-judge-1457", SameA);
    class NotAProvider {
      readonly note = "no decorator";
    }

    expect(
      sameFamilyWarnings(
        judge as never,
        [{ name: "w", model: "shared-model", modelProvider: NotAProvider }],
        "",
      ),
    ).toEqual([]);
  });

  it("an agent whose provider names no model is not compared", () => {
    @ModelProvider({
      name: "no-model-provider",
      driver: OpenAiCompatibleDriver({ baseUrl: "http://same.test/v1" }),
      timeout: seconds(5),
      maxStreamDuration: minutes(5),
    })
    class NoModel {}

    expect(codes(judgeOf("no-model-judge", SameA), NoModel)).toEqual([]);
  });
});

describe("#1457 what counts as a judge", () => {
  it("an undecorated class, an agent and a code judge are no model judges", () => {
    class Undecorated {
      readonly note = "no decorator";
    }
    const agents = [{ name: "w", model: "shared-model" }];

    expect(sameFamilyWarnings(Undecorated as never, agents, "")).toEqual([]);
    expect(sameFamilyWarnings(JudgelessAgent as never, agents, "")).toEqual([]);
    @Judge({ name: "code-1457-judge", output: PlainTextDto })
    class CodeJudge implements JudgeHandler<PlainTextDto> {
      judge = passes;
    }
    expect(sameFamilyWarnings(CodeJudge as never, agents, "")).toEqual([]);
  });

  it("a judge that names a model but no provider is compared by the model", () => {
    @Judge({
      maxModelCalls: 4,
      name: "model-only-judge",
      model: "openai/gpt-6",
      output: PlainTextDto,
      deps: [JudgeChatModel],
    })
    class ModelOnlyJudge implements JudgeHandler<PlainTextDto> {
      judge = passes;
    }

    expect(
      sameFamilyWarnings(ModelOnlyJudge as never, [{ name: "w", model: "openai/gpt-6-mini" }], ""),
    ).toHaveLength(1);
  });
});

describe("#1457 the agents of a graph and the retries message", () => {
  @Agent({
    name: "provider-agent-1457",
    prompt: inline("Write."),
    description: "x",
    model: "openai/gpt-6",
    modelProvider: SameA,
  })
  class ProviderAgent {}

  it("agentsOf lists the agents only, with their model and provider", () => {
    const graph = walkFlow([
      onStart(FamilyTaskStart).toAgent(ProviderAgent).toFinish(FamilyReply),
    ]).graph;

    expect(agentsOf(graph)).toStrictEqual([
      { name: "provider-agent-1457", model: "openai/gpt-6", modelProvider: SameA },
    ]);
  });

  it("names whether maxRetries is not set or 0", () => {
    const messageOf = (agent: new () => unknown) => {
      @Workflow({
        name: "retry-message-workflow",
        version: "1.0.0",
        runTtl: days(7),
        historyTtl: Ttl.Forever,
        flow: [
          onStart(FamilyTaskStart)
            .toAgent(agent as never)
            .toFinish(FamilyReply),
        ],
        defaults: { models: { maxTokens: 1000 } },
      })
      class RetryMessageWorkflow {}
      return checkWorkflow(RetryMessageWorkflow).warnings.map(({ message, nodes }) => ({
        message: message.replace(/^retry-message-workflow: /, ""),
        nodes,
      }));
    };

    expect(messageOf(NoRetryAgent)).toEqual([
      {
        message:
          "no-retry-agent: has judges but no retries (executionLimits.maxRetries is not set) — a rejected answer fails the run, and the judge's reason never reaches the model: set executionLimits.maxRetries to give it another try",
        nodes: ["no-retry-agent"],
      },
    ]);
    expect(messageOf(ZeroRetryAgent)).toEqual([
      {
        message:
          "zero-retry-agent: has judges but no retries (executionLimits.maxRetries is 0) — a rejected answer fails the run, and the judge's reason never reaches the model: set executionLimits.maxRetries to give it another try",
        nodes: ["zero-retry-agent"],
      },
    ]);
  });
});
