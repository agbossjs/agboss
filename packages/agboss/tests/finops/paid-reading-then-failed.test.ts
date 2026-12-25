/**
 * Review 0.1.4, the sweep after the masking of guarded files: a detector or a guardrail that was paid is told to the
 * step once when what follows it fails — the next text's detection, a guardrail's own code, the refusal's text.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LiveJudgeModel } from "../../src/components/judge-call.js";
import { LimitError, PiiError } from "../../src/core/error-families/limit-errors.js";
import { isPaidError } from "../../src/core/error-families/paid.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { BudgetPeriod, BudgetScope, BudgetUnit } from "../../src/budgets/budget.js";
import { fileMaskOf } from "../../src/files/file-mask.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { createArbiterModels } from "../../src/flow/runtime/launch/arbiter-call.js";
import { routerRunner } from "../../src/flow/runtime/runners/router.js";
import { makeJudgeNode } from "../../src/graph/agent-loop/judge-node.js";
import { meteredModel } from "../../src/graph/agent-loop/judge-model.js";
import { maskedRequest, outgoingMove } from "../../src/graph/agent-loop/model-pii.js";
import { makePrepareNode } from "../../src/graph/agent-loop/prepare-node.js";
import { screenedArguments } from "../../src/graph/agent-loop/tool-pii.js";
import { codeGuardrailDecision } from "../../src/guardrails/code-guardrail.js";
import { checkGuardrails } from "../../src/guardrails/runtime.js";
import { AIMessage, HumanMessage } from "../../src/langchain-adapter/messages.js";
import { ModelKind } from "../../src/llm/decision-errors.js";
import { PiiActionKind } from "../../src/pii/actions.js";
import { maskedModelText, modelReadingMaskOf } from "../../src/pii/model-boundary.js";
import { placeholderReadingOf } from "../../src/pii/placeholder-reading.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ToolCallDecision } from "../../src/tool-interceptors/decision.js";
import { seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";

vi.mock("../../src/flow/runtime/scope.js", async (original) => ({
  ...(await original<object>()),
  readInput: () => ({ read: [], fields: {} }),
}));
vi.mock("../../src/flow/runtime/history.js", async (original) => ({
  ...(await original<object>()),
  readerMemoryOf: () => ({ summaries: [], history: [] }),
  formatMemory: () => "the memory",
}));
vi.mock("../../src/flow/runtime/runners/boundary-input.js", () => ({
  boundaryInputOf: () => ({ input: "the input", pii: { values: [], key: null, tokens: {} } }),
}));
vi.mock("../../src/flow/runtime/step-frame.js", () => ({ visitNumberOf: () => 1 }));

const record = (caller: string): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(0.125),
  costSource: CostSource.Api,
});

const down = new Error("down");

const budgetSpent = (usage: readonly UsageRecord[]) =>
  new LimitError.Budget({
    budget: { name: "b" },
    scope: BudgetScope.Tenant,
    period: BudgetPeriod.Day,
    key: "k",
    unit: BudgetUnit.Usd,
    spent: usd(1),
    spentUsd: usd(1),
    usedTokens: 0,
    path: [],
    usage,
  });

/** What a step is told while `work` runs, and what `work` threw. */
async function failed(work: () => Promise<unknown>) {
  const told: string[] = [];
  const services = { reportUsage: (spent: UsageRecord) => void told.push(spent.caller) };
  const error: unknown = await runInFrame({ ...testFrame(), services }, work).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  return { told, error };
}

/** Policies whose detector is paid for each text (`pii:<text>`); it fails on `failsOn`, or finds a blocked value. */
function paidPolicies({
  failsOn,
  isBlocking = false,
  refusal,
}: {
  failsOn?: string;
  isBlocking?: boolean;
  refusal?: string;
}) {
  const action = { kind: PiiActionKind.Block };
  const finding = {
    policy: "p",
    kind: undefined,
    label: "card",
    action,
    start: 0,
    end: 1,
    rank: 0,
  };
  const policy = {
    name: "p",
    key: "k",
    meta: { name: "p", rules: [] },
    actions: new Map(),
    find: (text: string) =>
      text === failsOn
        ? Promise.reject(down)
        : Promise.resolve({
            findings: isBlocking ? [finding] : [],
            usage: [record(`pii:${text}`)],
          }),
    findNow: () => [],
    refusalOf: () => (refusal === undefined ? Promise.reject(down) : Promise.resolve(refusal)),
  };
  return new PiiPolicySet([policy] as never, "field-key");
}

describe("a guardrail that was paid, before one that fails without a spend of its own", () => {
  const checked = { text: "hi", component: { name: "a" }, side: "input" } as never;
  const paid = (isBlocked: boolean) => ({
    guardrail: { name: "paid-guardrail", kind: "code" },
    decide: (_checked: unknown, spent: UsageRecord[]) => {
      spent.push(record("guardrail:paid"));
      return Promise.resolve({ isBlocked, probability: isBlocked ? 1 : 0 });
    },
    refusal: () => Promise.reject(down),
  });

  it("is told once when the next one's code runs past its timeout", async () => {
    const clock = new VirtualClock();
    const hung = { check: () => new Promise<never>(() => undefined) };
    const slow = { type: Object, name: "slow-guardrail", kind: "code" } as never;
    const decide = codeGuardrailDecision(slow, () => hung, { timeout: seconds(5), clock });
    const guardrails = [paid(false), { guardrail: slow, decide, refusal: paid(false).refusal }];

    const pending = failed(() => checkGuardrails(guardrails as never, checked));
    await clock.advance(seconds(6));
    const { told, error } = await pending;

    expect(error).toBeInstanceOf(StepError.CodeTimeout);
    expect(told).toEqual(["guardrail:paid"]);
  });

  it("is told once when it blocks and its refusal cannot be made", async () => {
    const { told, error } = await failed(() => checkGuardrails([paid(true)] as never, checked));

    expect(error).toBe(down);
    expect(told).toEqual(["guardrail:paid"]);
  });
});

describe("a detection that found a blocked value, when the refusal's text cannot be made", () => {
  const set = paidPolicies({ isBlocking: true });

  it.each([
    ["a text of a model", () => maskedModelText(set, "a", {})],
    ["a text of a file", () => fileMaskOf(set, {})?.mask("a", {}) ?? Promise.resolve()],
    ["a model's reading", () => modelReadingMaskOf(set)?.(["a"]) ?? Promise.resolve()],
    ["an embedding's reading", () => placeholderReadingOf(set, ["a"])],
  ])("is told once: %s", async (_name, work) => {
    const { told, error } = await failed(work);

    expect(error).toBe(down);
    expect(told).toEqual(["pii:a"]);
  });
});

/** An agent's loop with one call before it in the visit, whose policies are `set`. */
const loopOf = (set: PiiPolicySet, changes: object = {}) => {
  const tool = {
    name: "write-tool",
    timeout: 30_000,
    input: z.object({ to: z.string() }),
  };
  const deps = {
    agent: { name: "alpha", instructions: "act", tools: [tool], answerTools: { tools: [] } },
    budgets: {
      exhausted: new AbortController().signal,
      tally: (records: readonly UsageRecord[]) => records,
      check: () => undefined,
      remaining: () => 5,
    },
    pii: set,
    ...changes,
  };
  const state = {
    runId: "run-1",
    messages: [],
    usage: [record("in the loop")],
    from: { usage: 0 },
    results: {},
    decisions: {},
    prepared: {},
    piiTokens: {},
    piiMasked: {},
    piiValues: [],
    piiKey: null,
    unsettledCalls: [],
  };
  return { deps: deps as never, state };
};

describe("an agent's loop: the paid detections of the step that failed, never the loop's earlier spend", () => {
  it("a request whose refusal cannot be made", async () => {
    const { deps, state } = loopOf(paidPolicies({ isBlocking: true }));

    const { told, error } = await failed(() => maskedRequest(state as never, deps));

    expect(error).toBe(down);
    expect(told).toEqual(["pii:act"]);
  });

  const request = { messages: [], tokens: {}, cache: {}, blocked: [], usage: [] };
  const finalAnswer = new AIMessage({
    content: [
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ],
  });

  it("a final answer whose later text cannot be searched, with the call that gave it", async () => {
    const { deps, state } = loopOf(paidPolicies({ failsOn: "two" }));

    const { told, error } = await failed(() =>
      outgoingMove(finalAnswer, request, state as never, deps, [record("the call")]),
    );

    expect(error).toBe(down);
    expect(told).toEqual(["the call", "pii:text", "pii:one", "pii:text"]);
  });

  it("a final answer whose refusal cannot be made, with the call that gave it", async () => {
    const { deps, state } = loopOf(paidPolicies({ isBlocking: true }));

    const { told, error } = await failed(() =>
      outgoingMove(new AIMessage({ content: "one" }), request, state as never, deps, [
        record("the call"),
      ]),
    );

    expect(error).toBe(down);
    expect(told).toEqual(["the call", "pii:one"]);
  });

  it("a tool call's arguments whose later string cannot be searched", async () => {
    const set = paidPolicies({ failsOn: "b" });

    const tool = { input: z.object({ to: z.string(), cc: z.string() }) };

    const { told, error } = await failed(() =>
      screenedArguments(set, { to: "a", cc: "b" }, {}, tool),
    );

    expect(error).toBe(down);
    expect(told).toEqual(["pii:a"]);
  });

  it("the last invalid answer, with the call that gave it and its check", async () => {
    const { deps, state } = loopOf(paidPolicies({}));
    const move = new AIMessage({ content: "mail <email:abcdef>" });

    const { told, error } = await failed(() =>
      outgoingMove(move, request, { ...state, invalidAnswers: 2 } as never, deps, [
        record("the call"),
      ]),
    );

    expect(error).toBeInstanceOf(StepError.AgentAnswerInvalid);
    expect(isPaidError(error) ? error.usage.map((each) => each.caller) : []).toEqual([
      "in the loop",
      "the call",
      "pii:mail <email:abcdef>",
    ]);
    expect(told).toEqual([]);
  });

  const moveOf = (...values: string[]) =>
    new AIMessage({
      content: "",
      tool_calls: values.map((to, index) => ({
        id: `c${String(index)}`,
        name: "write-tool",
        args: { to },
        type: "tool_call" as const,
      })),
    });

  it("an earlier call of the move, when a later one's arguments cannot be searched", async () => {
    const { deps, state } = loopOf(paidPolicies({ failsOn: "b" }));
    const node = makePrepareNode(deps);

    const { told, error } = await failed(() =>
      node({ ...state, move: moveOf("a", "b") } as never, undefined),
    );

    expect(error).toBe(down);
    expect(told).toEqual(["pii:a"]);
  });

  it("a call's arguments, when what a hook made of them cannot be searched", async () => {
    const instance = { beforeAnyTool: () => ToolCallDecision.allow({ input: { to: "b" } }) };
    const chain = { name: "gate", instance, toolType: undefined, beforeMethod: undefined };
    const { deps, state } = loopOf(paidPolicies({ failsOn: "b" }), {
      interceptors: () => [chain],
    });

    const { told, error } = await failed(() =>
      makePrepareNode(deps)({ ...state, move: moveOf("a") } as never, undefined),
    );

    expect(error).toBe(down);
    expect(told).toEqual(["pii:a"]);
  });
});

describe("a judge's and an arbiter's reading, when a later text of it cannot be searched", () => {
  const mask = modelReadingMaskOf(paidPolicies({ failsOn: "b" }));
  const messages = [new HumanMessage("a"), new HumanMessage("b")];
  const asked = { state: ["a", "b"], questions: {} };
  const unused = () => Promise.reject(new Error("no model is asked"));
  const callers = (records: readonly UsageRecord[]) => records.map((each) => each.caller);

  it("a judge's chat call keeps what the earlier texts cost", async () => {
    const spent: UsageRecord[] = [];
    const chat = { settings: { model: "m" }, model: { invoke: unused } };
    const binding = { kind: ModelKind.Chat, model: "m", chat };
    const model = meteredModel({ name: "q", binding: binding as never }, spent, mask);

    await expect(model.invoke(messages as never)).rejects.toBe(down);

    expect(callers(spent)).toEqual(["pii:a"]);
  });

  it("a judge's decision keeps what the earlier texts cost", async () => {
    const spent: UsageRecord[] = [];
    const binding = { kind: ModelKind.Decisions, model: "m", decide: unused };
    const model = meteredModel({ name: "q", binding: binding as never }, spent, mask);

    await expect(model.decide(asked)).rejects.toBe(down);

    expect(callers(spent)).toEqual(["pii:state", "pii:a"]);
  });

  const arbiterOf = (kind: "llm" | "jev", spent: UsageRecord[]) =>
    createArbiterModels(
      "desk-arbiter",
      { kind, model: "m" },
      {
        gateway: { decide: unused, chatModel: () => ({ invoke: unused }) },
        chatDefaults: { temperature: 0, maxTokens: 1000 },
      } as never,
      "judge",
    ).metered({ spent, reading: mask, beforeCall: () => Promise.resolve() });

  it("an arbiter's chat call keeps what the earlier texts cost", async () => {
    const spent: UsageRecord[] = [];

    await expect(arbiterOf("llm", spent).invoke(messages as never)).rejects.toBe(down);

    expect(callers(spent)).toEqual(["pii:a"]);
  });

  it("an arbiter's decision keeps what the earlier texts cost", async () => {
    const spent: UsageRecord[] = [];

    await expect(arbiterOf("jev", spent).decide(asked)).rejects.toBe(down);

    expect(callers(spent)).toEqual(["pii:state", "pii:a"]);
  });
});

describe("a judge that fails its agent's step", () => {
  /** All the step gets: what it was told and what the error carries. */
  const stepGets = ({ told, error }: Awaited<ReturnType<typeof failed>>) => [
    ...told,
    ...(isPaidError(error) ? error.usage.map((each) => each.caller) : []),
  ];

  const nodeOf = (set: PiiPolicySet, judge: object) => {
    const { deps, state } = loopOf(set, {
      agent: { name: "alpha", judges: [judge], answerTools: { tools: [] } },
    });
    const judged = { reply: "a", answer: null, retries: 0, seen: [], trajectory: [] };
    return (config?: object) =>
      makeJudgeNode(deps)({ ...state, ...judged, inputMessage: "task" } as never, config);
  };
  const answering = {
    kind: ModelKind.Chat,
    model: "m",
    chat: {
      settings: { model: "m" },
      model: {
        invoke: () =>
          Promise.resolve(
            new AIMessage({ content: "ok", response_metadata: { usage: { cost: 0.5 } } }),
          ),
      },
    },
  };
  const model = new LiveJudgeModel("q");

  it("its code past its timeout: the calls it paid for are told once, not the loop's earlier spend", async () => {
    const clock = new VirtualClock();
    const handler = {
      judge: async () => {
        await model.invoke("a");
        return new Promise(() => undefined);
      },
    };
    const judge = { name: "q", binding: answering, codeTimeout: seconds(5), handler };

    const pending = failed(() => nodeOf(paidPolicies({}), judge)({ configurable: { clock } }));
    await clock.advance(seconds(6));
    const result = await pending;

    expect(result.error).toBeInstanceOf(StepError.CodeTimeout);
    expect(stepGets(result)).toEqual(["pii:a", "judge:q"]);
  });

  it("a block rule refuses its reading: the detection is kept once, after the loop's spend", async () => {
    const handler = { judge: () => model.invoke("a") };
    const set = paidPolicies({ isBlocking: true, refusal: "no cards" });

    const result = await failed(() => nodeOf(set, { name: "q", binding: answering, handler })());

    expect(result.error).toBeInstanceOf(StepError.Agent);
    expect(stepGets(result)).toEqual(["in the loop", "pii:a"]);
  });
});

describe("a refusal that becomes the cause of another error", () => {
  const refusing = modelReadingMaskOf(paidPolicies({ isBlocking: true, refusal: "no cards" }));
  const deps = { gateway: {}, chatDefaults: { temperature: 0, maxTokens: 1000 } } as never;

  it("a declarative arbiter's judging fails with what its reading cost", async () => {
    const model = createArbiterModels("desk-arbiter", { kind: "llm", model: "m" }, deps, "judge");
    const question = { target: "desk", answer: "ok", criterion: "c", instructions: "i" };

    const verdict = await model.judge(question, refusing);

    expect(verdict).toMatchObject({
      kind: "failed",
      cause: expect.any(PiiError.Refused) as unknown,
    });
    expect(verdict.usage).toHaveLength(1);
  });

  it("an arbiter's own call keeps what its reading cost", async () => {
    const spent: UsageRecord[] = [];
    const model = createArbiterModels("desk-arbiter", { kind: "llm", model: "m" }, deps, "judge");
    const calls = model.metered({
      spent,
      reading: refusing,
      beforeCall: () => Promise.resolve(),
    });

    await expect(calls.invoke("a")).rejects.toBeInstanceOf(PiiError.Refused);

    expect(spent.map((each) => each.caller)).toEqual(["pii:a"]);
  });
});

describe("a router's input that was masked, when what follows fails", () => {
  const passing = {
    guardrail: { name: "g", kind: "code" },
    decide: (_checked: unknown, spent: UsageRecord[]) => {
      spent.push(record("guardrail:g"));
      return Promise.resolve({ isBlocked: false, probability: 0 });
    },
    refusal: () => Promise.resolve("no"),
  };

  function runOf(
    set: PiiPolicySet,
    guardrail: object,
    { launches = [] as string[], calls = 9 } = {},
  ) {
    const chooser = { routes: launches };
    const node = {
      id: "r",
      exits: { launches: new Map(launches.map((target) => [target, { launch: { chooser } }])) },
    };
    const deps = {
      graph: {},
      pii: { policiesOf: () => set },
      guardrails: { inputOf: () => [guardrail] },
      launchDecisionFor: () => ({ decide: () => Promise.reject(down) }),
    };
    let checks = 0;
    const check = (_state: unknown, _path: unknown, usage: readonly UsageRecord[]) => {
      checks += 1;
      if (checks > calls) throw budgetSpent(usage);
    };
    const budgets = { tally: (records: unknown) => records, check };
    const router = { instructions: "route", routes: [] };
    const engine = { route: () => Promise.reject(down) };
    const runner = routerRunner(
      node as never,
      router as never,
      engine as never,
      deps as never,
      budgets as never,
    );
    return failed(() =>
      runner({ path: [], usage: [], piiTokens: {}, visits: {} } as never, undefined),
    );
  }

  it("the memory's detection is told once when the input cannot be searched", async () => {
    const { told, error } = await runOf(paidPolicies({ failsOn: "the input" }), passing);

    expect(error).toBe(down);
    expect(told).toEqual(["pii:the memory"]);
  });

  it("every detection is told once when a guardrail cannot decide", async () => {
    const broken = { ...passing, decide: () => Promise.reject(down) };

    const { told, error } = await runOf(paidPolicies({}), broken);

    expect(error).toBe(down);
    expect(told).toEqual(["pii:the memory", "pii:the input"]);
  });

  it("the detections and the guardrails are told once when the launch cannot be decided", async () => {
    const { told, error } = await runOf(paidPolicies({}), passing, {
      launches: ["t1"],
    });

    expect(error).toBe(down);
    expect(told).toEqual(["pii:the memory", "pii:the input", "guardrail:g"]);
  });

  it("the error of a budget its guardrails exhausted carries the detections too, and nothing is told twice", async () => {
    const { told, error } = await runOf(paidPolicies({}), passing, { calls: 1 });

    expect(isPaidError(error) ? error.usage.map((each) => each.caller) : []).toEqual([
      "pii:the memory",
      "pii:the input",
      "guardrail:g",
    ]);
    expect(told).toEqual([]);
  });
});
