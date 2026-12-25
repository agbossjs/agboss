/**
 * #395 S6, #899, #1872 (shard `budget-loop`): what a failed node of an agent's loop carries out of it — the loop's calls,
 * retrievals, verdicts and decisions before its own, and what the loop spent.
 */
import { describe, expect, it } from "vitest";
import type { UsageRecord } from "../../../src/finops/usage.js";
import {
  CarriedOrder,
  carriedRecordsOf,
  carryRecords,
  type CarriedRecords,
} from "../../../src/flow/runtime/carried-records.js";
import { unrecordedSpendOf } from "../../../src/flow/runtime/carried-spend.js";
import { carryingLoopRecords, loopRecordsOf } from "../../../src/graph/agent-loop/loop-records.js";
import type { AgentLoopStateType } from "../../../src/graph/agent-loop/state.js";
import { GraphInterrupt } from "../../../src/langchain-adapter/graph.js";
import { usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

const verdict = (judge: string) => asFixture<CarriedRecords["judgeVerdicts"][number]>({ judge });
const spent = asFixture<UsageRecord>({ caller: "agent:a", costUsd: usd(1) });

const stateOf = (changes: object = {}): AgentLoopStateType =>
  asFixture<AgentLoopStateType>({
    usage: [spent],
    from: { usage: 0 },
    history: ["earlier", "turns"],
    trajectory: ["collected"],
    retrievals: ["read before"],
    judgeVerdicts: [verdict("first")],
    guardrailDecisions: ["let in"],
    callRecords: {},
    results: {},
    move: null,
    ...changes,
  });

const failureOf = (thrown: unknown, state = stateOf()): Promise<unknown> =>
  carryingLoopRecords(() => {
    throw thrown;
  })(state).catch((error: unknown) => error);

describe("the records of an agent's loop", () => {
  it("are the collected ones, then those of the move under way that ended, a call that was no JSON too", () => {
    const move = {
      tool_calls: [
        { id: "done", name: "find-tool", args: {} },
        { id: "running", name: "find-tool", args: {} },
      ],
      invalid_tool_calls: [{ id: "torn", name: "find-tool", args: "{" }],
    };
    const callRecords = { done: "done", torn: "torn" };
    const results = { done: { searches: [{ query: "q" }] }, torn: {} };

    expect(loopRecordsOf(stateOf({ move, callRecords, results }))).toEqual({
      toolCalls: ["collected", "done", "torn"],
      retrievals: ["read before", { query: "q", turnIndex: 2 }],
      judgeVerdicts: [verdict("first")],
      guardrailDecisions: ["let in"],
    });
  });

  it("are the collected ones alone between two moves", () => {
    expect(loopRecordsOf(stateOf())).toMatchObject({
      toolCalls: ["collected"],
      retrievals: ["read before"],
    });
  });
});

describe("a failed node of an agent's loop", () => {
  it("carries the loop's records before its own, and what the loop spent", async () => {
    const error = new Error("refused");
    carryRecords(error, { judgeVerdicts: [verdict("second")] }, CarriedOrder.After);

    expect(await failureOf(error)).toBe(error);
    expect(carriedRecordsOf(error)).toMatchObject({
      toolCalls: ["collected"],
      judgeVerdicts: [verdict("first"), verdict("second")],
    });
    expect(unrecordedSpendOf(error)).toEqual([spent]);
  });

  it("that threw a value that is no object carries them on an error with its text (#1872)", async () => {
    const failure = await failureOf("out of stock");

    expect(failure).toMatchObject({ message: "out of stock", cause: "out of stock" });
    expect(unrecordedSpendOf(failure)).toEqual([spent]);
  });

  it("that paused passes as it is and carries nothing", async () => {
    const pause = new GraphInterrupt([]);

    expect(await failureOf(pause)).toBe(pause);
    expect(carriedRecordsOf(pause).toolCalls).toEqual([]);
    expect(unrecordedSpendOf(pause)).toEqual([]);
  });

  it("that answered gives its update", async () => {
    const update = { modelCalls: 1 };

    expect(await carryingLoopRecords(() => Promise.resolve(update))(stateOf())).toBe(update);
  });
});
