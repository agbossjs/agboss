/**
 * #1618 AC4: `agboss check` for `BedrockDriver` — the offline capability matrix (no `ListFoundationModels`),
 * cross-region inference profiles, ARNs listed in `knownModels`, unsupported caching and reasoning refused,
 * unknown driver options found, and no static `AWS_ACCESS_KEY_ID` asked of `AwsAuth.iam()`.
 */
import { describe, expect, it } from "vitest";
import { type AgentsConfigOf } from "../../../src/config/types.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import { secret } from "../../../src/environments/secret.js";
import { checkModelUses } from "../../../src/models/check.js";
import {
  CachedPart,
  CacheRetention,
  ModelCost,
  ModelProvider,
  PromptCaching,
  Reasoning,
  ReasoningEffort,
} from "../../../src/models/index.js";
import { BedrockDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelUsesOf } from "../../../src/models/uses.js";
import { minutes, seconds, usd } from "../../../src/units/index.js";
import { providerStub } from "../stub.js";

const ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc";
const CRIS = "us.anthropic.claude-sonnet-4-20250514-v1:0";
const PRICE = { inputPerMillion: usd(3), outputPerMillion: usd(15) };
const prices = {
  [CRIS]: PRICE,
  "anthropic.claude-sonnet-4-20250514-v1:0": PRICE,
  "amazon.nova-pro-v1:0": PRICE,
  "amazon.nova-micro-v1:0": PRICE,
  "amazon.nova-premier-v1:0": PRICE,
  "deepseek.r1-v1:0": PRICE,
  "meta.llama3-2-11b-instruct-v1:0": PRICE,
  "meta.llama3-1-8b-instruct-v1:0": PRICE,
  "eu.mistral.pixtral-large-2502-v1:0": PRICE,
  "anthropic.claude-3-haiku-20240307-v1:0": PRICE,
  [ARN]: PRICE,
  "anthropic.nonexistent": PRICE,
};

const common = {
  timeout: seconds(30),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices(prices),
};

@ModelProvider({
  ...common,
  name: "bedrock-role-provider",
  description: "Bedrock, on the role",
  driver: BedrockDriver({ region: "us-east-1", knownModels: [ARN] }),
})
class RoleProvider {}

@ModelProvider({
  ...common,
  name: "bedrock-keys-provider",
  description: "Bedrock, on keys",
  driver: BedrockDriver({
    region: "us-east-1",
    auth: AwsAuth.credentials({
      accessKeyId: secret("AWS_ACCESS_KEY_ID"),
      secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
    }),
  }),
})
class KeysProvider {}

const config = (agents: AgentsConfigOf<string>["agents"]): AgentsConfigOf<string> => ({
  name: "check",
  version: "1",
  defaults: {
    models: { temperature: 0, maxTokens: 1000 },
    tools: { maxToolCalls: 1 },
    uncompactedTurns: 1,
  },
  agents,
});

const problemsOf = (agents: AgentsConfigOf<string>["agents"]) =>
  checkModelUses(
    modelUsesOf(config(agents), [], {}, new Map()),
    ModelProviderDirectory.of([RoleProvider, KeysProvider]),
    {
      env: {},
      send: providerStub([], []).fetch,
    },
  );

const agent = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  modelProvider: "bedrock-role-provider",
  description: "a",
  ...extra,
});

describe("#1618 AC4: the offline capability matrix", () => {
  it("passes Claude with a thinking budget and five-minute caching, behind a cross-region inference profile", async () => {
    expect(
      await problemsOf({
        thinker: agent(CRIS, {
          thinking: Reasoning.on({ budget: { tokens: 2048 } }),
          cache: PromptCaching.on({
            cachedParts: [CachedPart.SystemPrompt, CachedPart.Tools, CachedPart.History],
          }),
        }),
        cheap: agent("amazon.nova-micro-v1:0"),
        pro: agent("amazon.nova-pro-v1:0", { cache: PromptCaching.on() }),
        r1: agent("deepseek.r1-v1:0"),
        vision: agent("meta.llama3-2-11b-instruct-v1:0"),
      }),
    ).toEqual([]);
  });

  it("refuses an hour of caching: Bedrock keeps five minutes", async () => {
    const problems = await problemsOf({
      claude: agent(CRIS, { cache: PromptCaching.on({ retention: CacheRetention.OneHour }) }),
    });

    expect(problems).toEqual([
      {
        code: "model.unsupported-setting",
        key: "agents.claude.cache.retention",
        value: "1h",
        model: CRIS,
        supported: "retention 5m",
      },
    ]);
  });

  it("refuses caching on a model that has none, and a budget on one that cannot think", async () => {
    const problems = await problemsOf({
      llama: agent("meta.llama3-1-8b-instruct-v1:0", {
        cache: PromptCaching.on(),
        thinking: Reasoning.on({ budget: { tokens: 2048 } }),
      }),
    });

    expect(problems.map((problem) => [problem.key, problem.supported])).toEqual([
      ["agents.llama.thinking", "no reasoning"],
      ["agents.llama.cache", "no settable prompt caching"],
    ]);
  });

  it("refuses an effort on Claude (it takes a budget), and a budget on Nova (it takes an effort)", async () => {
    const problems = await problemsOf({
      claude: agent(CRIS, { thinking: Reasoning.on({ effort: ReasoningEffort.High }) }),
      nova: agent("amazon.nova-premier-v1:0", {
        thinking: Reasoning.on({ budget: { tokens: 4000 } }),
      }),
    });

    expect(problems.map((problem) => problem.key)).toEqual([
      "agents.claude.thinking",
      "agents.nova.thinking",
    ]);
    expect(problems[0]?.supported).toBe("efforts none; budget yes; effort with budget no");
    expect(problems[1]?.supported).toBe(
      "efforts low, medium, high; budget no; effort with budget no",
    );
  });

  it("a Nova model that reasons takes an effort", async () => {
    expect(
      await problemsOf({
        nova: agent("amazon.nova-premier-v1:0", {
          thinking: Reasoning.on({ effort: ReasoningEffort.Low }),
        }),
      }),
    ).toEqual([]);
  });

  it("serves no model of a family it does not know, and no ARN it was not told", async () => {
    const problems = await problemsOf({
      ghost: agent("anthropic.nonexistent"),
      profile: agent(ARN),
      other: agent("arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/other"),
    });

    // the listed ARN is served; the ghost is of no family, the other ARN is not listed
    expect(
      problems
        .filter((problem) => problem.code === "model.unknown-model")
        .map((problem) => problem.key),
    ).toEqual(["agents.ghost", "agents.other"]);
  });
});

describe("#1618 AC4: the driver's own checks", () => {
  it("finds an option its factory does not take, once recorded on the driver", () => {
    const driver = BedrockDriver({ region: "us-east-1", regoin: "x" } as never);

    expect(
      recordedOptionsOf(driver).flatMap((recorded) => recorded.unknown.map((one) => one.key)),
    ).toEqual(["regoin"]);
  });

  it("a region outside the form of a region name is refused where the endpoint is made", async () => {
    const { bedrockEndpointOf } = await import("../../../src/models/bedrock/bedrock-drivers.js");

    expect(bedrockEndpointOf({ region: "us-east-1" })).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com",
    );
    expect(bedrockEndpointOf({ region: "cn-north-1" })).toBe(
      "https://bedrock-runtime.cn-north-1.amazonaws.com.cn",
    );
    expect(bedrockEndpointOf({ region: "us-east-1", baseUrl: "https://vpce.test" })).toBe(
      "https://vpce.test",
    );
    expect(() => bedrockEndpointOf({ region: "evil.example.com/" })).toThrow(/region/);
    expect(() => bedrockEndpointOf({})).toThrow(/region/);
  });

  it("describes its region and its auth, never a secret", () => {
    expect(BedrockDriver({ region: "us-east-1" }).describes).toBe("bedrock us-east-1 (aws-iam)");
    expect(
      BedrockDriver({
        region: { variable: "AWS_REGION" } as never,
        auth: AwsAuth.credentials({ accessKeyId: secret("A"), secretAccessKey: secret("B") }),
      }).describes,
    ).toBe("bedrock $AWS_REGION (aws-credentials)");
  });
});
