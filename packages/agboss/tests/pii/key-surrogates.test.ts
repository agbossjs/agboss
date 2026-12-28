/**
 * Spec answer r3 (2026-12-24): in the copy of the history a model reads, a key that holds personal data is a surrogate — the same for the
 * same key in every request, turn and process — so a thread never gets stuck on a past call; a final answer's free keys are the same
 * surrogates. A block rule still refuses, and the stored history stays as it is.
 */
import { inTenant } from "../../src/flow/context/tenant-scope.js";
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
import { fieldLabelOf } from "../../src/dto/redact.js";
import { ToolArguments } from "../../src/dto/standard/framework.js";
import { JudgeReading } from "../../src/graph/agent-loop/judge-reading.js";
import { outgoingMove } from "../../src/graph/agent-loop/model-pii.js";
import { argumentsRefusalOf, screenedArguments } from "../../src/graph/agent-loop/tool-pii.js";
import { AIMessage, HumanMessage } from "../../src/langchain-adapter/messages.js";
import { actionReadingOf } from "../../src/pii/action-reading.js";
import {
  hasSurrogateKey,
  KeySurrogates,
  type KeySurrogateResults,
} from "../../src/pii/key-surrogates.js";
import { keyRefusalOf, surrogateKeyRefusalOf } from "../../src/pii/key-refusal.js";
import { PiiKeyPurpose, purposeDigestOf, tenantDigestOf } from "../../src/pii/key-hierarchy.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { maskForModel, modelReadingMaskOf } from "../../src/pii/model-boundary.js";
import type { ModelReadingMask } from "../../src/pii/model-boundary.js";
import type {
  PiiMatch,
  PiiPolicyHandler,
  PiiPolicyMeta,
} from "../../src/pii/pii-policy.decorator.js";
import { piiPolicyMetaOf } from "../../src/pii/policy-checks.js";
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
import { inTenantFrame } from "../helpers/frame.js";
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
  ["tokenize", PiiKind.Email.tokenize(), /^<email:[0-9a-f]{16}>$/],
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
      const screened = await screenedArguments(set, { to: { [key]: 1 } }, past.tokens);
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

describe("one key at two tenants", () => {
  const set = setOf(PiiKind.Email.mask());
  const surrogateAt = async (tenantId: string, of = set): Promise<string | undefined> =>
    inTenantFrame(tenantId, async () => (await sentKeys(of, { [ALICE]: 1 }))[0]);

  it("is one surrogate within a tenant, in every request and process, and another one at each other tenant", async () => {
    const acme = await surrogateAt("acme");
    expect(acme).toMatch(/^<email>#[0-9a-f]{8}$/);
    expect(await surrogateAt("acme")).toBe(acme);
    expect(await surrogateAt("acme", setOf(PiiKind.Email.mask()))).toBe(acme);
    const others = await Promise.all(["globex", "acme2", "", "acm"].map((id) => surrogateAt(id)));
    expect(new Set([acme, ...others]).size).toBe(5);
  });

  it("outside a step, as in a compaction before the run, it is the surrogate of the tenant's steps", async () => {
    const shownAt = (tenantId: string): Promise<string[]> =>
      inTenant(tenantId, () => sentKeys(set, { [ALICE]: 1 }));
    expect(await shownAt("acme")).toEqual([await surrogateAt("acme")]);
    expect(await shownAt("globex")).toEqual([await surrogateAt("globex")]);
  });

  it("is made with a key of its own purpose: no token, cache key or hash of the same text begins as it does", async () => {
    const digest = (await surrogateAt("acme"))?.split("#")[1] ?? "";
    for (const purpose of Object.values(PiiKeyPurpose))
      expect(purposeDigestOf(set.fieldKey, purpose, ALICE).slice(0, 8)).not.toBe(digest);
  });
});

describe("what a surrogate is made of", () => {
  const { KeySurrogate } = PiiKeyPurpose;
  /** Outside a step there is no tenant: `""`. */
  const digest = (root: string, key: string): string =>
    purposeDigestOf(purposeDigestOf(root, KeySurrogate, ""), KeySurrogate, key).slice(0, 8);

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
  @PiiPolicy({ name: "employee-id-pii-policy", action: PiiAction.mask() })
  class EmployeeIdPiiPolicy implements PiiPolicyHandler {
    findMatches(): readonly PiiMatch[] {
      return [];
    }
  }
  const employees = runtimePolicyOf({
    meta: asFixture<PiiPolicyMeta>(piiPolicyMetaOf(EmployeeIdPiiPolicy)),
    instance: new EmployeeIdPiiPolicy(),
    key: "k",
  });
  const contact = setOf(PiiKind.Email.mask());
  const set = new PiiPolicySet([...contact.policies, employees], "field-key", contact.values);
  const none = new PiiPolicySet([], "field-key");
  const refusalOf = async (args: Record<string, unknown>, at = set) =>
    argumentsRefusalOf(at, await screenedArguments(at, args, {}));

  // no request of this loop made any of them: an earlier answer of the thread did, or another agent's
  it.each([
    ["a kind", "<email>#7f3a91ab"],
    ["the number of a collision", "<email>#7f3a91ab#2"],
    ["other letter case", "<Email>#7F3A91AB"],
    ["text around it", "owner <email>#7f3a91ab (paid)"],
    ["text a surrogate has between its mask and its digest", "<email>'s share#7f3a91ab"],
    ["a sensitive field's label", "of <vault-phrase>, late#7f3a91ab"],
    ["a project's kind", "<employee-id> on leave#7f3a91ab"],
    ["a kind of another agent's project policy", "<badge-number>#7f3a91ab"],
    ["a field's label with an underscore, of another agent", "<national_id>#7f3a91ab"],
    ["a token of such a field", "<national_id:7f3a91>"],
    ["a value shown in part", "a•••@example.com#7f3a91ab"],
    ["the digits a card keeps", "•••• 4242#7f3a91ab"],
    ["a token", "<email:7f3a91>"],
    ["a token in capitals", "<EMAIL:7F3A91>"],
    ["a token with the digest of its spelling", "<email:7f3a91>#7f3a91ab"],
  ])("%s: refused at any depth, by its form alone", async (_name, key) => {
    for (const args of [{ [key]: 1 }, { by: [{ deep: { [key]: 1 } }] }])
      for (const at of [set, none]) {
        const refusal = await refusalOf(args, at);
        // an agent with no policies knows the built-in kinds and every whole surrogate
        if (at === none && /late|leave/.test(key)) expect(refusal).toBeUndefined();
        else
          expect(refusal?.content).toMatch(
            /stands for a hidden value.*keep such a value in a field/,
          );
      }
  });

  it.each([
    "city",
    "<b>",
    "<b>#2",
    "<email>#",
    "<email>#7f3a91a",
    "<email>#7f3a91abc",
    "<b>order</b> #12345678",
    "#7f3a91ab",
    "commit#7f3a91ab of <email>",
    "<email:cc>",
    "to <email>",
  ])("%s is a key like any other", async (key) => {
    expect(await refusalOf({ [key]: 1 })).toBeUndefined();
  });

  it.each(["<email>", "<Email>", "<email>#2", "<email>#12", "<pii>"])(
    "%s alone is a surrogate whose digest the model left out",
    async (key) => {
      expect(await refusalOf({ [key]: 1 })).toBeDefined();
    },
  );

  it("every surrogate made is refused, whatever the rule and the text around the value", async () => {
    for (const [, rule] of MASKING)
      for (const key of [
        ALICE,
        `${ALICE}'s share`,
        `of ${ALICE.toUpperCase()}`,
        `${ALICE} ${BOB}`,
      ]) {
        const [made = ""] = await sentKeys(setOf(rule), { [key]: 1 });
        for (const at of [set, none]) expect(await refusalOf({ [made]: 1 }, at)).toBeDefined();
      }
  });

  it("the surrogate of a sensitive field's value is told, whatever a field may be named", async () => {
    for (const name of ["userId", "national_id", "$ref", "größe"]) {
      const value = { label: fieldLabelOf(name), value: "quartz heron", action: PiiAction.mask() };
      const own = new PiiPolicySet([], "field-key", [value]);
      const [made = ""] = await sentKeys(own, { "of quartz heron, late": 1 });
      expect(made).toMatch(/, late#[0-9a-f]{8}$/);
      expect(await refusalOf({ [made]: 1 }, own)).toBeDefined();
    }
  });

  it("a value may refer to one, and a name the tool declares may look like one", async () => {
    const [key, tool] = ["<email>#7f3a91ab", { input: z.object({ "<email>#7f3a91ab": z.any() }) }];
    expect(await refusalOf({ note: `see ${key}` })).toBeUndefined();
    const declared = asFixture<NonNullable<Parameters<typeof screenedArguments>[3]>>(tool);
    const screened = await screenedArguments(set, { [key]: 1 }, {}, declared);
    expect(await argumentsRefusalOf(set, screened)).toBeUndefined();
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
  const test = testWith(TotalsApplication, { storage: "listed" });
  const generate = vi.spyOn(ScriptedChatModel.prototype, "_generate");
  beforeEach(() => {
    vi.stubEnv("KEYS_PII_KEY", "test-key");
    generate.mockClear();
    paid.length = 0;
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

  test("a surrogate of an earlier answer, unknown to this agent's loop, never reaches the tool as a key", async ({
    app,
    mockModel,
  }) => {
    const script = mockModel(TotalsAgent);
    script.thenReturn(
      callTool(PayTool, { owner: "Ann", totals: { "<email>#7f3a91ab": 5 } }),
      replyWith(TotalsDto, { owner: "Ann", totals: { rent: 1 } }),
    );

    await execute(app, TotalsStart, { text: "pay" });

    expect(paid).toEqual([]);
    expect(JSON.stringify(generate.mock.calls.at(-1)?.[0])).toContain("stands for a hidden value");
  });
});

describe("key surrogates and refusals edge contracts", () => {
  const spent = (caller: string): UsageRecord => ({
    ...ZERO_USAGE,
    provider: "test-provider",
    caller,
    model: "m",
    costUsd: 0.1 as never,
    costSource: CostSource.Api,
  });

  const emptyResults = (): KeySurrogateResults => ({
    tokens: {},
    blocked: [],
    usage: [],
    cached: {},
  });

  it("surrogateKeyRefusalOf uses the surrogate-key kind and keyRefusalOf keeps the finding label", () => {
    expect(surrogateKeyRefusalOf([]).piiKind).toBe("surrogate-key");
    const refusal = keyRefusalOf(
      {
        label: "email",
        policy: "mail-pii-policy",
        start: 0,
        end: 1,
        action: PiiAction.mask(),
        key: "k",
        kind: PiiKind.Email,
        rank: 0,
      },
      [],
      true,
    );
    expect(refusal.piiKind).toBe("email");
  });

  it("uses the matching policy's own secret for the surrogate digest, not the first policy's", async () => {
    const first = runtimePolicyOf({
      meta: { name: "phones-pii-policy", rules: [PiiKind.Phone.mask()], deps: [] },
      instance: {},
      key: "phone-key",
    });
    const second = runtimePolicyOf({
      meta: {
        name: "mail-pii-policy",
        rules: [PiiKind.Email.mask()],
        secret: secret("KEYS_PII_KEY"),
        deps: [],
      },
      instance: {},
      key: "mail-own-key",
    });
    const set = new PiiPolicySet([first, second], "field-key");
    const results = emptyResults();
    const out = await new KeySurrogates(set, results, {}).shown({ [ALICE]: 1 });
    const digest = tenantDigestOf("mail-own-key", PiiKeyPurpose.KeySurrogate, "", ALICE).slice(
      0,
      8,
    );
    expect(Object.keys(out as Record<string, unknown>)).toEqual([`<email>#${digest}`]);
  });

  it("tokenizes keys with surrounding uppercase or whitespace without adding a digest, while escaped values keep a digest", async () => {
    const set = setOf(PiiKind.Email.tokenize());
    const spaced = `  ${ALICE}`;
    const results = emptyResults();
    const out = await new KeySurrogates(set, results, {}).shown({ [spaced]: 1 });
    const [spacedKey] = Object.keys(out as Record<string, unknown>);
    expect(spacedKey).toMatch(/^ {2}<email:[0-9a-f]{16}>$/);
    expect(Object.keys(results.tokens)).toHaveLength(1);

    const escaped = "alice\\u0040example.com";
    const escapedResults = emptyResults();
    const escapedOut = await new KeySurrogates(set, escapedResults, {}).shown({ [escaped]: 1 });
    const [escapedKey] = Object.keys(escapedOut as Record<string, unknown>);
    expect(escapedKey).toMatch(/^<email:[0-9a-f]{16}>#[0-9a-f]{8}$/);
  });

  it("reuses known tokens from context, returns the original object when nothing changes, records usage, and does not cache refused keys", async () => {
    const oldTokens = emptyResults();
    const oldSet = new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: { name: "contact-pii-policy", rules: [PiiKind.Email.tokenize()], deps: [] },
          instance: {},
          key: "old-k",
        }),
      ],
      "old-root",
    );
    const oldShown = await new KeySurrogates(oldSet, oldTokens, {}).shown({ [ALICE]: 1 });
    const [oldToken] = Object.keys(oldShown as Record<string, unknown>);

    // Different current key with previousKey: only `this.context.known` can preserve `oldToken`
    const rotatedTokenSet = new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: { name: "contact-pii-policy", rules: [PiiKind.Email.tokenize()], deps: [] },
          instance: {},
          key: "new-k",
          previousKey: "old-k",
        }),
      ],
      "new-root",
    );
    const freshResults = emptyResults();
    const freshShown = await new KeySurrogates(rotatedTokenSet, freshResults, {}).shown({
      [ALICE]: 1,
    });
    const [freshToken] = Object.keys(freshShown as Record<string, unknown>);
    expect(freshToken).not.toBe(oldToken);

    const rotatedResults = emptyResults();
    const rotatedShown = await new KeySurrogates(rotatedTokenSet, rotatedResults, {
      known: oldTokens.tokens,
    }).shown({ [ALICE]: 1 });
    expect(Object.keys(rotatedShown as Record<string, unknown>)).toEqual([oldToken]);

    const clean = { city: "Haifa" };
    const cleanResults = emptyResults();
    const cleanOut = await new KeySurrogates(rotatedTokenSet, cleanResults, {}).shown(clean);
    expect(cleanOut).toBe(clean);

    const noPrevSet = setOf(PiiKind.Email.mask(), "field-key");
    const key = noPrevSet.maskCacheKeyOf(ALICE, false);
    const pollutedCache = { [key]: "value-cache-entry", "key:undefined": "bogus-entry" };
    const uncachedResults = emptyResults();
    const uncached = await new KeySurrogates(noPrevSet, uncachedResults, {
      cache: pollutedCache,
    }).shown({ [ALICE]: 1 });
    expect(Object.keys(uncached as Record<string, unknown>)[0]).toMatch(/^<email>#[0-9a-f]{8}$/);
    expect(Object.keys(uncachedResults.cached)).toEqual([`key:${key}`]);

    const usagePolicy = runtimePolicyOf({
      meta: { name: "billable-pii-policy", action: PiiAction.mask(), deps: [] },
      instance: {
        findMatches: (text: string) => (text.includes("secret") ? [{ start: 0, end: 6 }] : []),
      },
      key: "k",
    });
    const spyFind = vi.spyOn(usagePolicy, "find").mockResolvedValue({
      findings: [
        {
          start: 0,
          end: 6,
          label: "billable",
          policy: "billable-pii-policy",
          action: PiiAction.mask(),
          key: "k",
          kind: PiiKind.Email,
          rank: 0,
        },
      ],
      usage: [spent("key-search")],
    });
    const usageResults = emptyResults();
    await new KeySurrogates(new PiiPolicySet([usagePolicy], "field-key"), usageResults, {}).shown({
      secret: 1,
    });
    expect(usageResults.usage.map((u) => u.caller)).toEqual(["key-search"]);
    spyFind.mockRestore();

    const blockResults = emptyResults();
    await new KeySurrogates(setOf(PiiKind.Email.block()), blockResults, {}).shown({ [ALICE]: 1 });
    expect(blockResults.blocked).toHaveLength(1);
    expect(blockResults.cached).toEqual({});
  });

  it("does not reserve a key that is itself being replaced when renaming colliding surrogates", async () => {
    const firstKey = "first-secret";
    const digest = tenantDigestOf("field-key", PiiKeyPurpose.KeySurrogate, "", firstKey).slice(
      0,
      8,
    );
    const collidingKey = `<pair>#${digest}`;
    const set = new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: { name: "pair-pii-policy", action: PiiAction.mask(), deps: [] },
          instance: {
            findMatches: (text: string) =>
              text === firstKey || text === collidingKey ? [{ start: 0, end: text.length }] : [],
          },
          key: "k",
        }),
      ],
      "field-key",
    );
    const out = await new KeySurrogates(set, emptyResults(), {}).shown({
      [firstKey]: 1,
      [collidingKey]: 2,
    });
    const keys = Object.keys(out as Record<string, unknown>);
    expect(keys[0]).toBe(collidingKey);
    expect(keys[1]).not.toBe(collidingKey);
  });

  it("hasSurrogateKey ignores bare declarative policy names", () => {
    const set = new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: { name: "orders-pii-policy", rules: [PiiKind.Email.mask()], deps: [] },
          instance: {},
          key: "k",
        }),
      ],
      "field-key",
    );
    expect(hasSurrogateKey({ "<orders>": 1 }, new Set(), set)).toBe(false);
    expect(hasSurrogateKey({ "<email>": 1 }, new Set(), set)).toBe(true);
  });
});
