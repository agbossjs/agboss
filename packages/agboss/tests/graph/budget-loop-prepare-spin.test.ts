/**
 * #1525 (budget-loop shard) — the prepare node under a declared `loopPolicy`, over fakes: a call at
 * `identicalCalls.failAt` fails the move with `LimitError.ToolSpin`, and the error carries what the loop
 * spent so far and what this preparing spent — the PII search of the very call that spun.
 */
import { AIMessage } from "../../src/langchain-adapter/index.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LimitError } from "../../src/index.js";
import { usd } from "../../src/units/index.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { argsDigestOf } from "../../src/graph/agent-loop/move-entries.js";
import { makePrepareNode } from "../../src/graph/agent-loop/prepare-node.js";

const record = (costUsd: number, caller = "x"): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

const tool = {
  name: "write-tool",
  timeout: 30_000,
  input: z.looseObject({}),
};

const logged = { tool: "write-tool", argsDigest: argsDigestOf({ to: "a" }), outcome: "ok" };

const state = {
  runId: "run-1",
  usage: [record(1, "before"), record(0.5, "loop")],
  from: { usage: 1, approvals: 0 },
  flowPath: ["s", "alpha"],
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
  spinLog: [logged, logged],
  unsettledCalls: [],
} as never;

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
      usage: [record(0.125, "detect")],
    }),
  refusalError: () => Promise.resolve(undefined),
};

describe("#1525: a spin found while preparing", () => {
  it("fails with the loop's spend and the preparing's own, before any approval", async () => {
    const tally = vi.fn((records: readonly UsageRecord[]) => records);
    const node = makePrepareNode({
      agent: {
        name: "alpha",
        tools: [tool],
        loopPolicy: { identicalCalls: { failAt: 3 }, windowSize: 20, ignoreTools: [] },
      },
      budgets: { exhausted: new AbortController().signal, tally, remaining: () => 5 },
      pii: set,
    } as never);

    const failure = await node(state, undefined).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LimitError.ToolSpin);
    expect(failure).toMatchObject({ count: 3, spentUsd: 1.625 });
    expect((failure as LimitError.ToolSpin).usage.map((u) => u.caller)).toEqual(["loop", "detect"]);
  });
});
