/**
 * Spec answer r3 (2026-12-24): in the copy of the history a model reads, a key that holds personal data is a surrogate — the same for the
 * same key in every request, turn and process — so a thread never gets stuck on a past call; a final answer's free keys are the same
 * surrogates. A block rule still refuses, and the stored history stays as it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  PiiAction,
  PiiKind,
  PiiPolicy,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  secret,
  type PiiRule,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { Nested, Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ToolArguments } from "../../src/dto/standard/framework.js";
import { JudgeReading } from "../../src/graph/agent-loop/judge-reading.js";
import { outgoingMove } from "../../src/graph/agent-loop/model-pii.js";
import { argumentsRefusalOf, screenedArguments } from "../../src/graph/agent-loop/tool-pii.js";
import { AIMessage, HumanMessage } from "../../src/langchain-adapter/messages.js";
import { actionReadingOf } from "../../src/pii/action-reading.js";
import { PiiKeyPurpose, purposeDigestOf } from "../../src/pii/key-hierarchy.js";
import { maskForModel, modelReadingMaskOf } from "../../src/pii/model-boundary.js";
import type { ModelReadingMask } from "../../src/pii/model-boundary.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { callTool, replyWith, replyWithInvalidAnswer, testWith } from "../../src/testing/index.js";
import { ScriptedChatModel } from "../../src/testing/scripted-chat-model.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";
import {
  ApprovalDesk,
  ChatAppChannel,
  ChatAppToolApproval,
} from "../channels/approval.workflow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { answerOf, execute, onStart } from "../helpers/flow.js";
import { SharedExecutionRecordRepository } from "../helpers/shared-infrastructure.js";

const ALICE = "alice@example.com";
const BOB = "bob@example.com";

const setOf = (rule: PiiRule, fieldKey = "field-key", previousRoot?: string): PiiPolicySet =>
  new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "contact-pii-policy", rules: [rule], deps: [] },
        instance: {},
        key: "k",
      }),
    ],
    fieldKey,
    [{ label: "vault-phrase", value: "quartz heron", action: PiiAction.mask() }],
    fieldKey,
    previousRoot === undefined ? {} : { rootKey: previousRoot },
  );
const callOf = (args: Record<string, unknown>): AIMessage =>
  new AIMessage({ content: "", tool_calls: [{ id: "1", name: "send", args }] });
const argsOf = (message: unknown): Record<string, unknown> =>
  (message as AIMessage).tool_calls?.[0]?.args ?? {};

async function sentKeys(set: PiiPolicySet, args: Record<string, unknown>): Promise<string[]> {
  const { messages, blocked } = await maskForModel(set, [callOf(args)], {});
  expect(blocked).toEqual([]);
  return Object.keys(argsOf(messages[0]));
}

const MASKING: readonly (readonly [string, PiiRule, RegExp])[] = [
  ["mask", PiiKind.Email.mask(), /^<email>#[0-9a-f]{8}$/],
  ["mask in part", PiiKind.Email.mask({ keepDomain: true }), /@example\.com#[0-9a-f]{8}$/],
  ["tokenize", PiiKind.Email.tokenize(), /^<email:[0-9a-f]{6}>$/],
];

describe.each(MASKING)("a past call's key under %s", (_name, rule, form) => {
  const set = setOf(rule);

  it("is a surrogate of its own, at any depth, its values kept, the call in the history untouched", async () => {
    const args = { [ALICE]: 1, by: [{ [BOB]: { note: ALICE } }], city: "Haifa" };
    const past = callOf(args);

    const { messages, blocked } = await maskForModel(set, [new HumanMessage("hi"), past], {});

    expect(blocked).toEqual([]);
    const sent = argsOf(messages[1]);
    expect(JSON.stringify(sent)).not.toMatch(/alice|bob@/);
    const [alice, by, city] = Object.entries(sent);
    expect(alice).toEqual([expect.stringMatching(form), 1]);
    const [bob] = Object.keys((by?.[1] as object[])[0] ?? {});
    expect(bob).toMatch(form);
    expect(bob).not.toBe(alice?.[0]);
    expect(city).toEqual(["city", "Haifa"]);
    expect(argsOf(past)).toEqual(args);
  });

  it("is the same whatever stands before it, and in another process with the same key", async () => {
    const [alone] = await sentKeys(set, { [ALICE]: 1 });
    expect(await sentKeys(set, { [BOB]: 1, [ALICE]: 1 })).toContain(alone);
    expect(await sentKeys(setOf(rule), { x: 0, [ALICE]: 2 })).toEqual(["x", alone]);
  });

  it("no two keys of an object become one", async () => {
    const [alone = ""] = await sentKeys(set, { [ALICE]: 1 });
    // the same address in another spelling, and a key the model wrote after it read the surrogate
    const keys = await sentKeys(set, { [ALICE]: 1, "Alice@example.com": 2, [alone]: 3 });
    expect(new Set(keys).size).toBe(3);
    expect(keys[2]).toBe(alone);
    expect(keys[0]).toBe(`${alone}#2`);
  });

  it("is searched once in a loop, and keeps its surrogate when the key of the application rotates", async () => {
    const first = await maskForModel(setOf(rule, "old"), [callOf({ [ALICE]: 1 })], {});
    const rotated = setOf(rule, "new", "old");
    const { messages } = await maskForModel(
      rotated,
      [callOf({ [ALICE]: 1 })],
      first.tokens,
      first.cache,
    );
    expect(argsOf(messages[0])).toEqual(argsOf(first.messages[0]));
    expect(JSON.stringify(first.cache)).not.toContain("alice");
  });

  it("a new call with the key, or with its surrogate, is refused", async () => {
    const past = await maskForModel(set, [callOf({ [ALICE]: 1 })], {});
    const [copied = ""] = Object.keys(argsOf(past.messages[0]));
    for (const key of [ALICE, copied]) {
      const screened = await screenedArguments(
        set,
        { to: { [key]: 1 } },
        past.tokens,
        undefined,
        past.cache,
      );
      const refusal = await argumentsRefusalOf(set, screened);
      expect(refusal?.refusal).toBeInstanceOf(PiiError.Refused);
      expect(refusal?.content).not.toContain("alice");
    }
  });

  it("a judge's chat reads the same surrogate", async () => {
    const [alone] = await sentKeys(set, { [ALICE]: 1 });
    const reading = new JudgeReading(asFixture<ModelReadingMask>(modelReadingMaskOf(set)));
    const read = await reading.input([callOf({ [ALICE]: 1 })]);
    expect(argsOf(read[0])).toEqual({ [alone ?? ""]: 1 });
  });
});

describe("what a surrogate is made of", () => {
  const digest = (root: string, key: string): string =>
    purposeDigestOf(root, PiiKeyPurpose.KeySurrogate, key).slice(0, 8);

  it("the set's key — an execution's own — or the policy's secret when it has one", async () => {
    const own = setOf(PiiKind.Email.mask()).withFieldKey("execution-key");
    expect(await sentKeys(own, { [ALICE]: 1 })).toEqual([
      `<email>#${digest("execution-key", ALICE)}`,
    ]);

    const secretive = new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: {
            name: "contact-pii-policy",
            rules: [PiiKind.Email.mask()],
            secret: secret("KEYS_PII_KEY"),
            deps: [],
          },
          instance: {},
          key: "policy-key",
        }),
      ],
      "field-key",
    ).withFieldKey("execution-key");
    expect(await sentKeys(secretive, { [ALICE]: 1 })).toEqual([
      `<email>#${digest("policy-key", ALICE)}`,
    ]);
  });

  it("a token alone stands only for the spelling it reveals to: another one has its digest", async () => {
    const set = setOf(PiiKind.Email.tokenize());
    const upper = "Alice@example.com";
    const [token = ""] = await sentKeys(set, { [ALICE]: 1 });
    expect(await sentKeys(set, { [upper]: 1 })).toEqual([`${token}#${digest("field-key", upper)}`]);
    expect(await sentKeys(set, { [`${ALICE} ${upper}`]: 1 })).toEqual([
      `${token} ${token}#${digest("field-key", `${ALICE} ${upper}`)}`,
    ]);
  });

  it("the token of a key is the token of the same value in a text, and is revealed there", async () => {
    const set = setOf(PiiKind.Email.tokenize());
    const { messages, tokens } = await maskForModel(set, [callOf({ [ALICE]: ALICE })], {});
    const [[key, value] = []] = Object.entries(argsOf(messages[0]));
    expect(value).toBe(key);
    expect(tokens).toEqual({ [String(key)]: ALICE });
  });
});

describe("a new call with a surrogate the model copied", () => {
  const set = setOf(PiiKind.Email.mask());
  const refusalOf = async (args: Record<string, unknown>, cache: Record<string, string>) =>
    argumentsRefusalOf(set, await screenedArguments(set, args, {}, undefined, cache));

  it("is refused also with the number of a collision, and says to use a field", async () => {
    const past = await maskForModel(set, [callOf({ [ALICE]: 1, city: 1 })], {});
    const [copied = ""] = Object.keys(argsOf(past.messages[0]));
    for (const key of [copied, `${copied}#2`]) {
      const refusal = await refusalOf({ by: [{ [key]: 1 }] }, past.cache);
      expect(refusal?.content).toMatch(/stands for a hidden value.*keep such a value in a field/);
    }
    // a clean key of the history is a key like any other, and so is one that only looks like a surrogate
    expect(await refusalOf({ city: 1, "<email>#00000000": 1 }, past.cache)).toBeUndefined();
    expect(await refusalOf({ [copied]: 1 }, {})).toBeUndefined();
  });
});

it("a run whose sensitive context values are unknown refuses a key as it refuses a text", async () => {
  const reading = actionReadingOf(
    asFixture<NonNullable<Parameters<typeof actionReadingOf>[0]>>({
      workflowPolicies: setOf(PiiKind.Email.mask()),
      hasSensitiveContexts: true,
      contextValuesOf: () => [],
    }),
    {},
  );
  const judge = new JudgeReading(asFixture<ModelReadingMask>(reading));
  await expect(judge.input([callOf({ city: 1 })])).rejects.toMatchObject({
    refusal: expect.stringContaining("sensitive context values are not known") as unknown,
  });
});

it("a sensitive value in a key is a surrogate too", async () => {
  const [key] = await sentKeys(setOf(PiiKind.Email.mask()), { "of quartz heron": 1 });
  expect(key).toMatch(/^of <vault-phrase>#[0-9a-f]{8}$/);
});

it("a block of a message that is neither a text nor a file is read as a call is", async () => {
  const message = new HumanMessage({ content: [{ type: "custom", data: { [ALICE]: 1 } }] });
  const { messages } = await maskForModel(setOf(PiiKind.Email.mask()), [message], {});
  expect(JSON.stringify(messages[0]?.content)).toMatch(/"data":\{"<email>#[0-9a-f]{8}":1\}/);
});

describe("a block rule", () => {
  const set = setOf(PiiKind.Email.block());

  it("refuses a past call, a judge's chat, naming the policy and never the key", async () => {
    const { blocked } = await maskForModel(set, [callOf({ [ALICE]: 1 })], {});
    const refusal = await set.refusalError(blocked, []);
    expect(refusal?.refusal).toContain("the PII policy contact-pii-policy");
    expect(`${String(refusal)} ${JSON.stringify(refusal)}`).not.toContain("alice");
    const reading = new JudgeReading(asFixture<ModelReadingMask>(modelReadingMaskOf(set)));
    await expect(reading.input([callOf({ [ALICE]: 1 })])).rejects.toBeInstanceOf(PiiError.Refused);
  });
});

describe("the final answer", () => {
  const deps = (set: PiiPolicySet) => ({
    pii: { withValues: () => ({ withFieldKey: () => set }) },
    agent: {
      name: "alpha",
      tools: [],
      answerTools: {
        tools: [
          {
            name: "answer",
            definition: { parameters: z.toJSONSchema(z.object({ [BOB]: z.string() })) },
          },
        ],
      },
    },
  });
  const state = {
    piiTokens: {},
    piiMasked: {},
    piiValues: [],
    piiKey: null,
    usage: [],
    from: { usage: 0 },
  };
  const request = { messages: [], tokens: {}, cache: {}, blocked: [], usage: [] };
  const answerOf = (args: Record<string, unknown>) =>
    new AIMessage({ content: "", tool_calls: [{ id: "1", name: "answer", args }] });

  it.each(MASKING)("shows the history's surrogate for a free key under %s", async (_name, rule) => {
    const set = setOf(rule);
    const [alone = ""] = await sentKeys(set, { [ALICE]: 1 });
    const moved = await outgoingMove(
      answerOf({ [BOB]: "kept", totals: { [ALICE]: 1 } }),
      request,
      state as never,
      deps(set) as never,
      [],
    );
    // a declared name is the project's code, whatever it reads as
    expect(moved).toMatchObject({ kind: "move" });
    expect(moved.kind === "move" && argsOf(moved.move)).toEqual({
      [BOB]: "kept",
      totals: { [alone]: 1 },
    });
  });

  it("a call beside it that is no answer keeps its key: the tool's task refuses it", async () => {
    const move = answerOf({ totals: { city: 1 } });
    const other = { id: "2", name: "send", args: { [ALICE]: 1 } };
    const moved = await outgoingMove(
      new AIMessage({ content: "", tool_calls: [...(move.tool_calls ?? []), other] }),
      request,
      state as never,
      deps(setOf(PiiKind.Email.mask())) as never,
      [],
    );
    expect(moved.kind === "move" && moved.move.tool_calls?.map(({ args }) => args)).toEqual([
      { totals: { city: 1 } },
      { [ALICE]: 1 },
    ]);
  });

  it("is refused by a block rule", async () => {
    const set = setOf(PiiKind.Email.block());
    await expect(
      outgoingMove(
        answerOf({ totals: { [ALICE]: 1 } }),
        request,
        state as never,
        deps(set) as never,
        [],
      ),
    ).rejects.toBeInstanceOf(PiiError.Refused);
  });
});

/** Any map: its keys are data. */
class TotalsDto {
  @Text({ prompt: "whose" })
  owner!: string;

  @Nested(ToolArguments, { prompt: "the totals by person" })
  totals!: ToolArguments;
}

const paid: TotalsDto[] = [];

@Tool({
  name: "pay-tool",
  description: "Pays",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: TotalsDto,
  output: TotalsDto,
  approval: ChatAppToolApproval,
})
class PayTool {
  execute(input: TotalsDto): Promise<TotalsDto> {
    paid.push(input);
    return Promise.resolve(input);
  }
}

@PiiPolicy({
  name: "mail-pii-policy",
  description: "Hides addresses",
  rules: [PiiKind.Email.mask()],
  secret: secret("KEYS_PII_KEY"),
})
class MailPolicy {}

@Agent({
  name: "totals-agent",
  description: "Answers",
  prompt: inline("Answer."),
  output: TotalsDto,
  model: "test/totals",
  tools: [PayTool],
})
class TotalsAgent {}

@WorkflowStart({ name: "totals-workflow-start", description: "x", input: WorkflowStartTextDto })
class TotalsStart {}

@WorkflowFinish({ name: "totals-workflow-finish", description: "x", output: TotalsDto })
class TotalsFinish {}

@Workflow({
  name: "totals-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(TotalsStart).toAgent(TotalsAgent).toFinish(TotalsFinish)],
  providers: [ApprovalDesk],
  defaults: { models: { maxTokens: 1000, temperature: 0 } },
})
class TotalsWorkflow {}

@Application({
  name: "totals-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [TotalsWorkflow],
  piiPolicies: [MailPolicy],
  channels: [ChatAppChannel],
  providers: [SharedExecutionRecordRepository],
  budgets: TEST_BUDGETS,
})
class TotalsApplication {}

describe("an agent whose call and whose answer had such a key", () => {
  const test = testWith(TotalsApplication);
  const generate = vi.spyOn(ScriptedChatModel.prototype, "_generate");
  beforeEach(() => {
    vi.stubEnv("KEYS_PII_KEY", "test-key");
    generate.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("goes on, over a pause and a restart: the refused call without its arguments, the answer with one surrogate in every request", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    const script = mockModel(TotalsAgent);
    script.respondWith(() => {
      const turns = [
        callTool(PayTool, { owner: "Ann", totals: { [ALICE]: 5 } }),
        replyWithInvalidAnswer(TotalsDto, { totals: { [ALICE]: 5 } }),
        callTool(PayTool, { owner: "Ann", totals: { rent: 5 } }),
      ] as const;
      const last = replyWith(TotalsDto, { owner: "Ann", totals: { [ALICE]: 5, rent: 1 } });
      return turns[script.requests.length - 1] ?? last;
    });

    const paused = await execute(app, TotalsStart, { text: "pay" });
    const restarted = await recoverApp();
    const { output } = await restarted.resume(answerOf(paused, { approved: true }));

    // the script keeps the text of each message only: here the calls are read as well
    const sent = generate.mock.calls.map(([messages]) => JSON.stringify(messages));
    expect(paid.map(({ totals }) => Object.keys(totals))).toEqual([["rent"]]);
    expect(sent[1]).toContain("the PII policy mail-pii-policy");
    const surrogates = sent.map((request) => [
      ...new Set(request.match(/<email>#[0-9a-f]{8}/g) ?? []),
    ]);
    expect(surrogates).toEqual([[], [], [expect.any(String)], surrogates[2]]);
    expect(sent.join()).not.toContain("alice");
    expect(output).toBeInstanceOf(TotalsDto);
    expect(output).toEqual({ owner: "Ann", totals: { [surrogates[2]?.[0] ?? ""]: 5, rent: 1 } });
  });
});
