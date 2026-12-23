/**
 * Spec answer r2 (#1707, 2026-12-24): a key of an object at the model boundary cannot be masked — a masked key could merge with another
 * and lose a value — so one a policy finds a value in refuses the call. The refusal names the policy, never the key.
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
import {
  maskForModel,
  modelReadingMaskOf,
  type ModelReadingMask,
} from "../../src/pii/model-boundary.js";
import { freeKeysOf, namesOfDtos, namesOfSchema } from "../../src/pii/object-keys.js";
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
  it.each(RULES)(
    "a past call's key refuses the request, whatever the rule does: %s",
    async (_name, rule) => {
      const set = setOf(rule);
      for (const args of [
        { [EMAIL]: 1 },
        { by: { [EMAIL]: [] } },
        { list: [{ [`to ${EMAIL}`]: 1 }] },
      ]) {
        const { blocked, messages } = await maskForModel(
          set,
          [new HumanMessage("hi"), callOf(args)],
          {},
        );
        expect(messages).toHaveLength(2);
        expect(refusedText(await set.refusalError(blocked, []))).toContain(
          "the PII policy contact-pii-policy",
        );
      }
    },
  );

  it("a key that holds a sensitive field's value names the field", async () => {
    const set = setOf(PiiKind.Email.mask());
    const { blocked } = await maskForModel(set, [callOf({ "quartz heron": 1 })], {});
    expect(refusedText(await set.refusalError(blocked, []))).toContain(
      "the sensitive field vault-phrase",
    );
  });

  it("a block of a message that is neither a text nor a file is read as a call is", async () => {
    const set = setOf(PiiKind.Email.mask());
    const message = new HumanMessage({ content: [{ type: "custom", data: { [EMAIL]: 1 } }] });
    expect((await maskForModel(set, [message], {})).blocked).toHaveLength(1);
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
  it("is refused for a key of a past call, without the value", async () => {
    const reading = new JudgeReading(
      asFixture<ModelReadingMask>(modelReadingMaskOf(setOf(PiiKind.Email.mask()))),
    );
    const refusal: unknown = await reading
      .input([callOf({ [EMAIL]: 1 })])
      .catch((error: unknown) => error);
    refusedText(refusal);
    await expect(reading.input([callOf({ to: EMAIL })])).resolves.toHaveLength(1);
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
});
