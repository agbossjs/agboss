/**
 * #1295c (budget-loop shard) — the node that prepares the calls of a move before any approval, each rule on its own
 * over fakes: what a question's invalid ask says (every issue by its path and reason, no value) and that it asks
 * nobody, what the PII search and a hook's reported usage cost is the loop's spend, the tokens it made are kept, and
 * a hook's reported remote execution is kept with the call.
 */
import { AIMessage } from "../../src/langchain-adapter/index.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { usd } from "../../src/units/index.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { makePrepareNode } from "../../src/graph/agent-loop/prepare-node.js";
import { ToolCallDecision } from "../../src/tool-interceptors/decision.js";
import { PreparedFrom } from "../../src/graph/agent-loop/state.js";
import { inToolCallFrame } from "../../src/flow/context/frame.js";
import { inTestFrame } from "../helpers/frame.js";

const record = (costUsd: number, caller = "x"): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

const stateOf = (name: string, args: Record<string, unknown>, changes: object = {}) =>
  ({
    runId: "run-1",
    move: new AIMessage({
      content: "",
      tool_calls: [{ id: "c1", name, args, type: "tool_call" }],
    }),
    results: {},
    decisions: {},
    prepared: {},
    piiTokens: {},
    piiValues: [],
    piiKey: null,
    unsettledCalls: [],
    ...changes,
  }) as never;

const tally = vi.fn((records: readonly UsageRecord[]) => records);
const budgets = { exhausted: new AbortController().signal, tally, remaining: () => 5 };

const askTool = (issues: { path: (string | number)[]; message: string }[]) => ({
  name: "ask-tool",
  timeout: 30_000,
  question: {},
  input: {
    safeParse: () => ({ success: false, error: { issues } }),
  },
});

describe("#1295c: a question's arguments", () => {
  it("that are no valid ask ask nobody: every issue named by its path and its reason, in order, no value", async () => {
    const tool = askTool([
      { path: ["q"], message: "Required" },
      { path: ["to", 0], message: "Expected string" },
    ]);
    const node = makePrepareNode({ agent: { name: "alpha", tools: [tool] }, budgets } as never);

    const out = await node(stateOf("ask-tool", { secret: "x" }), undefined);

    expect(out.questionAnswers).toEqual({
      c1: { tool: "ask-tool", problem: "invalid input: q: Required; to[0]: Expected string" },
    });
    expect(out.prepared).toMatchObject({ c1: { kind: "invalid", from: PreparedFrom.Model } });
    expect(out.usage).toEqual([]);
  });
});

describe("#1295c: what preparing spends", () => {
  const tool = {
    name: "write-tool",
    timeout: 30_000,
    input: z.looseObject({}),
  };

  it("the search of the arguments is the loop's spend, and the tokens it made are kept", async () => {
    const set = {
      isEmpty: false,
      policies: [],
      values: [],
      withValues: () => set,
      withFieldKey: () => set,
      findInKey: () => Promise.resolve({ findings: [], usage: [] }),
      mask: (text: string) =>
        Promise.resolve({
          masked: { text: `<${text}>`, blocked: [], tokens: { [`<${text}>`]: text } },
          usage: [record(0.125, "detect")],
        }),
      refusalError: () => Promise.resolve(undefined),
    };
    const node = makePrepareNode({
      agent: { name: "alpha", tools: [tool] },
      budgets,
      pii: set,
    } as never);

    const out = await node(stateOf("write-tool", { to: "a" }), undefined);

    expect(out.usage).toEqual([record(0.125, "detect")]);
    expect(out.piiTokens).toEqual({ "<a>": "a" });
    expect(out.prepared).toMatchObject({
      c1: { kind: "ready", shown: { to: "<a>" }, args: { to: "a" } },
    });
  });

  it("a call through a hook chain is ready as the model's and spends nothing of its own", async () => {
    const instance = {
      beforeAnyTool: () => ToolCallDecision.allow(),
    };
    const chain = { name: "gate", instance, toolType: undefined, beforeMethod: undefined };
    const node = makePrepareNode({
      agent: { name: "alpha", tools: [tool] },
      budgets,
      interceptors: () => [chain],
    } as never);

    const out = await node(stateOf("write-tool", { to: "a" }), undefined);

    expect(out.prepared).toMatchObject({ c1: { kind: "ready", from: PreparedFrom.Model } });
    expect(out.usage).toEqual([]);
  });

  it("a call with a stored result is left alone", async () => {
    const node = makePrepareNode({ agent: { name: "alpha", tools: [tool] }, budgets } as never);

    const out = await node(
      stateOf("write-tool", { to: "a" }, { results: { c1: { callId: "c1" } } }),
      undefined,
    );

    expect(out.prepared).toEqual({});
  });

  it("does not tally when a PII search produces no usage records, and keeps usage on invalid non-question tools", async () => {
    tally.mockClear();
    const set = {
      isEmpty: false,
      policies: [],
      values: [],
      withValues: () => set,
      withFieldKey: () => set,
      findInKey: () => Promise.resolve({ findings: [], usage: [] }),
      mask: (text: string) =>
        Promise.resolve({
          masked: { text, blocked: [], tokens: {} },
          usage: [],
        }),
      refusalError: () => Promise.resolve(undefined),
    };
    const invalidTool = {
      name: "bad-tool",
      timeout: 30_000,
      input: Object.assign(z.looseObject({}), {
        safeParse: () => ({ success: false, error: { issues: [] } }),
      }),
    };
    const node = makePrepareNode({
      agent: { name: "alpha", tools: [invalidTool] },
      budgets,
      pii: set,
    } as never);

    const out = await node(stateOf("bad-tool", { a: 1 }), undefined);

    expect(tally).not.toHaveBeenCalled();
    expect(out.prepared).toMatchObject({ c1: { kind: "invalid" } });
    expect(out.usage).toEqual([]);

    const paidSet = {
      ...set,
      withValues: () => paidSet,
      withFieldKey: () => paidSet,
      mask: (text: string) =>
        Promise.resolve({
          masked: { text, blocked: [], tokens: {} },
          usage: [record(0.2, "pii")],
        }),
    };
    const paidNode = makePrepareNode({
      agent: { name: "alpha", tools: [invalidTool] },
      budgets,
      pii: paidSet,
    } as never);
    const paidOut = await paidNode(stateOf("bad-tool", { a: "hello" }), undefined);
    expect(paidOut.usage).toEqual([record(0.2, "pii")]);
  });

  it("keeps spend from the first search when re-screening an allow({ input }) rewrite throws", async () => {
    const first = record(0.15, "first-search");
    const reported: UsageRecord[] = [];
    const set = {
      isEmpty: false,
      policies: [],
      values: [],
      withValues: () => set,
      withFieldKey: () => set,
      findInKey: () => Promise.resolve({ findings: [], usage: [] }),
      mask: vi
        .fn()
        .mockResolvedValueOnce({
          masked: { text: "a", blocked: [], tokens: {} },
          usage: [first],
        })
        .mockRejectedValueOnce(new Error("second search failed")),
      refusalError: () => Promise.resolve(undefined),
    };
    const chain = {
      name: "gate",
      instance: { beforeAnyTool: () => ToolCallDecision.allow({ input: { to: "b" } }) },
      toolType: undefined,
      beforeMethod: undefined,
    };
    const node = makePrepareNode({
      agent: { name: "alpha", tools: [tool] },
      budgets,
      pii: set,
      interceptors: () => [chain],
    } as never);

    await expect(
      inTestFrame(() =>
        inToolCallFrame("outer", { reportUsage: (r) => reported.push(r) }, () =>
          node(stateOf("write-tool", { to: "a" }), undefined),
        ),
      ),
    ).rejects.toThrow("second search failed");

    expect(reported).toEqual([first]);
  });
});
