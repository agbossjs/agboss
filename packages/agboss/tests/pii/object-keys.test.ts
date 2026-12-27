/**
 * Spec answers r2 and r3 (#1707, 2026-12-24): a key of an object a policy finds a value in refuses a new call, whatever the rule does, and
 * under a block rule the history too (what other rules make of it there: `key-surrogates.test.ts`). The refusal names the policy, never the key.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PiiAction, PiiKind, type PiiRule } from "../../src/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { Nested, Text } from "../../src/dto/index.js";
import { declaredNamesOf, declaredNamesOfTool } from "../../src/graph/agent-loop/declared-names.js";
import { JudgeReading } from "../../src/graph/agent-loop/judge-reading.js";
import { argumentsRefusalOf, screenedArguments } from "../../src/graph/agent-loop/tool-pii.js";
import { AIMessage, HumanMessage } from "../../src/langchain-adapter/messages.js";
import { maskForModel } from "../../src/pii/model-boundary.js";
import { recordField } from "../../src/dto/metadata.js";
import { METADATA_KEY } from "../../src/polyfills/symbol-metadata.js";
import { freeKeysOf, namesOfDtos, namesOfSchema, searchedKeys } from "../../src/pii/object-keys.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { asFixture } from "../helpers/as-fixture.js";

type ToolSchema = NonNullable<Parameters<typeof declaredNamesOfTool>[0]>;

const EMAIL = "alice@example.com";
const setOf = (rule: PiiRule, asked: string[] = []): PiiPolicySet =>
  new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "contact-pii-policy", rules: [rule], deps: [] },
        instance: {},
        key: "k",
      }),
      runtimePolicyOf({
        meta: { name: "asked-pii-policy", action: PiiAction.mask(), deps: [] },
        instance: {
          findMatches: (text: string) => {
            asked.push(text);
            return [];
          },
        },
        key: "k",
      }),
    ],
    "field-key",
    [{ label: "vault-phrase", value: "quartz heron", action: PiiAction.mask() }],
  );
const RULES: readonly (readonly [string, PiiRule])[] = [
  ["mask", PiiKind.Email.mask()],
  ["mask in part", PiiKind.Email.mask({ keepDomain: true })],
  ["tokenize", PiiKind.Email.tokenize()],
  ["block", PiiKind.Email.block()],
];
const callOf = (args: Record<string, unknown>): AIMessage =>
  new AIMessage({ content: "", tool_calls: [{ id: "1", name: "send", args }] });

/** The refusal's text; it holds no value. */
function refusedText(refusal: unknown): string {
  expect(refusal).toBeInstanceOf(PiiError.Refused);
  const { refusal: text } = refusal as PiiError.Refused;
  expect(`${text} ${String(refusal)} ${JSON.stringify(refusal)}`).not.toMatch(/alice|heron/);
  return text;
}

describe("the messages a model is sent", () => {
  it("a past call's key refuses the request under a block rule, at any depth", async () => {
    const set = setOf(PiiKind.Email.block());
    for (const args of [
      { [EMAIL]: 1 },
      { by: { [EMAIL]: [] } },
      { list: [{ [`to ${EMAIL}`]: 1 }] },
    ]) {
      const { blocked, messages, cache } = await maskForModel(
        set,
        [new HumanMessage("hi"), callOf(args)],
        {},
      );
      expect(messages).toHaveLength(2);
      expect(JSON.stringify([messages, cache])).not.toContain(EMAIL);
      expect(refusedText(await set.refusalError(blocked, []))).toContain(
        "the PII policy contact-pii-policy",
      );
    }
  });

  it("clean keys refuse nothing, are searched once, and not when a tool declares them", async () => {
    const asked: string[] = [];
    const set = setOf(PiiKind.Email.mask(), asked);
    const messages = [callOf({ city: "Haifa", to: EMAIL }), callOf({ city: "Lod", to: EMAIL })];

    const first = await maskForModel(set, messages, {}, {}, new Set(["to"]));
    expect(first.blocked).toEqual([]);
    expect((first.messages[0] as AIMessage).tool_calls?.[0]?.args).toEqual({
      city: "Haifa",
      to: "<email>",
    });
    expect(asked.filter((text) => text === "city")).toHaveLength(1);
    expect(asked).not.toContain("to");

    await maskForModel(set, messages, {}, first.cache, new Set(["to"]));
    expect(asked.filter((text) => text === "city")).toHaveLength(1);
  });
});

describe("a tool's call", () => {
  it("names the sensitive field whose value its key holds", async () => {
    const set = setOf(PiiKind.Email.mask());
    const screened = await screenedArguments(set, { "quartz heron": 1 }, {});
    expect(refusedText((await argumentsRefusalOf(set, screened))?.refusal)).toContain(
      "the sensitive field vault-phrase",
    );
  });

  it.each(RULES)("is refused before it runs for a key: %s", async (_name, rule) => {
    const set = setOf(rule);
    const refusal = await argumentsRefusalOf(set, await screenedArguments(set, { [EMAIL]: 1 }, {}));
    expect(refusedText(refusal?.refusal)).toContain("contact-pii-policy");
    expect(refusal?.content).not.toContain(EMAIL);
  });

  it("runs when only a declared name reads as a value", async () => {
    const set = setOf(PiiKind.Email.mask());
    const screened = await screenedArguments(
      set,
      { [EMAIL]: 1 },
      {},
      asFixture<ToolSchema>({ input: z.object({ [EMAIL]: z.number() }) }),
    );
    expect(await argumentsRefusalOf(set, screened)).toBeUndefined();
  });
});

describe("a judge's chat", () => {
  it("through a reading of no known policies is refused for a key it would mask", async () => {
    const reading = new JudgeReading((texts) =>
      Promise.resolve({
        texts: texts.map((text) => text.replace(EMAIL, "<email>")),
        tokens: {},
        usage: [],
      }),
    );
    const refusal: unknown = await reading
      .input([callOf({ [EMAIL]: 1 })])
      .catch((error: unknown) => error);
    refusedText(refusal);
    const [read] = await reading.input([callOf({ to: EMAIL })]);
    expect((read as AIMessage).tool_calls?.[0]?.args).toEqual({ to: "<email>" });
  });
});

describe("the names a schema declares", () => {
  class CityDto {
    @Text({ prompt: "its name" })
    title!: string;
  }
  class PlaceDto {
    @Nested(CityDto, { prompt: "the city" })
    city!: CityDto;
  }

  it("are those of every DTO below, and of every object of a JSON schema", () => {
    expect([...namesOfDtos([PlaceDto])]).toEqual(["city", "title"]);
    const input = z.object({
      a: z.array(z.object({ b: z.string() })),
      c: z.union([z.object({ d: z.number() }), z.null()]),
    });
    expect([...namesOfSchema(z.toJSONSchema(input))].sort()).toEqual(["a", "b", "c", "d"]);
    expect([...declaredNamesOfTool(asFixture<ToolSchema>({ input }))].sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    expect([...declaredNamesOfTool(undefined)]).toEqual([]);
    const piped = z
      .object({ rawField: z.string(), when: z.date() })
      .transform(({ rawField }) => ({ outField: rawField }));
    expect([...declaredNamesOfTool(asFixture<ToolSchema>({ input: piped }))].sort()).toEqual([
      "rawField",
      "when",
    ]);
    const symbolKeyed = z.object({ [Symbol("sym")]: z.string(), symKnown: z.string() });
    expect([...declaredNamesOfTool(asFixture<ToolSchema>({ input: symbolKeyed }))]).toEqual([
      "symKnown",
    ]);

    const cached = z.object({ cachedField: z.string() });
    const first = declaredNamesOfTool(asFixture<ToolSchema>({ input: cached }));
    const second = declaredNamesOfTool(asFixture<ToolSchema>({ input: cached }));
    expect([...first]).toEqual(["cachedField"]);
    expect(second).toBe(first);
    const definition = { parameters: z.toJSONSchema(z.object({ answer: z.string() })) };
    const names = declaredNamesOf(
      asFixture<Parameters<typeof declaredNamesOf>[0]>({
        tools: [{ input }],
        answerTools: { tools: [{ definition }] },
      }),
    );
    expect([...names].sort()).toEqual(["a", "answer", "b", "c", "d"]);
  });

  it("are left out of the keys to search, at any depth, each key once", () => {
    const value = [{ a: { x: 1 } }, { x: { y: 2 } }, "text", null];
    expect([...freeKeysOf(value, new Set(["a"]))]).toEqual(["x", "y"]);
  });

  it("handles cyclic DTOs and null schema records without looping or throwing", () => {
    class NodeDto {
      @Text({ prompt: "value" })
      value!: string;
    }
    const meta = Reflect.get(NodeDto, METADATA_KEY) as DecoratorMetadataObject;
    recordField(
      meta,
      asFixture<Parameters<typeof recordField>[1]>({
        name: "self",
        element: { kind: "dto", dto: NodeDto },
      }),
    );
    expect([...namesOfDtos([NodeDto])]).toEqual(["value", "self"]);
    expect([...namesOfSchema(null)]).toEqual([]);
    expect([...namesOfSchema({ properties: null })]).toEqual([]);
  });
});

describe("searchedKeys spend and empty sets", () => {
  const spent = (caller: string): UsageRecord => ({
    ...ZERO_USAGE,
    provider: "test-provider",
    caller,
    model: "m",
    costUsd: usd(0.1),
    costSource: CostSource.Api,
  });

  it("returns empty immediately when the policy set is empty", async () => {
    const empty = new PiiPolicySet([], "field-key");
    const hostile = Object.defineProperty({}, "bad", {
      enumerable: true,
      get() {
        throw new Error("should not walk empty policy set");
      },
    });
    const result = await searchedKeys(empty, hostile, new Set());
    expect(result).toEqual({ findings: [], usage: [] });
  });

  it("accumulates usage across searched keys and reports prior spend if a later search throws", async () => {
    const first = spent("key-1");
    const second = spent("key-2");
    const calls: string[] = [];
    const policy = {
      name: "costly-pii-policy",
      meta: { name: "costly-pii-policy", action: PiiAction.mask(), deps: [] },
      actions: new Map(),
      find: (text: string) => {
        calls.push(text);
        if (text === "a") return Promise.resolve({ findings: [], usage: [first] });
        if (text === "b") return Promise.resolve({ findings: [], usage: [second] });
        return Promise.reject(new Error("boom"));
      },
      findNow: () => [],
      refusalOf: () => Promise.resolve(""),
    };
    const set = new PiiPolicySet([policy as never], "field-key");
    expect((await searchedKeys(set, { a: 1, b: 2 }, new Set())).usage).toEqual([first, second]);

    const reported: UsageRecord[] = [];
    const base = testFrame();
    const frame = {
      ...base,
      services: { ...base.services, reportUsage: (r: UsageRecord) => reported.push(r) },
    };
    await expect(
      runInFrame(frame, () => searchedKeys(set, { a: 1, fail: 2 }, new Set())),
    ).rejects.toThrow("boom");
    expect(reported).toEqual([first]);
  });
});
