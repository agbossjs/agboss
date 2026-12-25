/**
 * #1525 (budget-loop shard) — the prepare node loads a loop policy's module only for an agent that
 * declares `identicalCalls`: an agent with no policy, or with `consecutiveErrors` only, never reaches it.
 */
import { AIMessage } from "../../src/langchain-adapter/index.js";
import { describe, expect, it, vi } from "vitest";
import type { UsageRecord } from "../../src/finops/usage.js";
import { makePrepareNode } from "../../src/graph/agent-loop/prepare-node.js";

vi.mock("../../src/graph/agent-loop/loop-policy.js", () => ({
  preparedSpinChecked: () => {
    throw new Error("the loop policy's module was reached");
  },
}));

const tool = {
  name: "write-tool",
  timeout: 30_000,
  input: { safeParse: (args: unknown) => ({ success: true, data: args }) },
};

const state = {
  runId: "run-1",
  move: new AIMessage({
    content: "",
    tool_calls: [{ id: "c1", name: "write-tool", args: { to: "a" }, type: "tool_call" }],
  }),
  results: {},
  decisions: {},
  prepared: {},
  piiTokens: {},
  piiValues: [],
  piiKey: null,
  spinLog: [],
  unsettledCalls: [],
} as never;

const budgets = {
  exhausted: new AbortController().signal,
  tally: (records: readonly UsageRecord[]) => records,
  remaining: () => 5,
};

describe("#1525: the policy's module is loaded only for identicalCalls", () => {
  it.each([
    ["no policy", undefined],
    [
      "consecutiveErrors only",
      { consecutiveErrors: { failAt: 3 }, windowSize: 20, ignoreTools: [] },
    ],
  ])("%s: the call is ready, the module never reached", async (_name, loopPolicy) => {
    const node = makePrepareNode({
      agent: { name: "alpha", tools: [tool], ...(loopPolicy === undefined ? {} : { loopPolicy }) },
      budgets,
    } as never);

    const out = await node(state, undefined);

    expect(out.prepared).toMatchObject({ c1: { kind: "ready" } });
  });
});
