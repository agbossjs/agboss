/**
 * #1525 — the pieces of a declared `loopPolicy` on their own: `[limits.loop-policy-invalid]` over a
 * config, its resolution for the loop, the `LimitError.ToolSpin` sentence and facts (an empty one
 * too), the window and the streak of the run-time module.
 */
import { describe, expect, it } from "vitest";
import { LimitError, ToolSpinReason } from "../../../src/index.js";
import type { AgentsConfigOf } from "../../../src/config/types.js";
import {
  loopPolicyProblems,
  loopPolicyViolations,
  resolveLoopPolicy,
} from "../../../src/graph/agent-loop/limits.js";
import {
  collectedSpins,
  earlierKeysOf,
  identicalAttemptOf,
  moveEntriesOf,
  preparedSpinChecked,
  spinChecked,
} from "../../../src/graph/agent-loop/loop-policy.js";
import { argsDigestOf } from "../../../src/graph/agent-loop/move-entries.js";
import {
  PreparedFrom,
  type AgentLoopStateType,
  type PreparedCall,
  type SpinEntry,
  type StoredToolCall,
} from "../../../src/graph/agent-loop/state.js";
import { ToolDataStatus } from "../../../src/graph/agent-loop/tool-data.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import { usd } from "../../../src/units/index.js";
import { AIMessage } from "../../../src/langchain-adapter/index.js";

describe("#1525: [limits.loop-policy-invalid]", () => {
  const tools = ["search-tool", "fetch-tool"];

  it("a valid policy has no problem", () => {
    expect(
      loopPolicyProblems(
        {
          identicalCalls: { remindAt: 2, failAt: 3 },
          consecutiveErrors: { failAt: 20 },
          windowSize: 1,
          ignoreTools: ["fetch-tool"],
        },
        20,
        tools,
      ),
    ).toEqual([]);
  });

  it.each([
    [
      { remindAt: 3, failAt: 3 },
      ["identicalCalls.remindAt is 3, not below failAt 3: the reminder would never be read"],
    ],
    [
      { remindAt: 4, failAt: 3 },
      ["identicalCalls.remindAt is 4, not below failAt 3: the reminder would never be read"],
    ],
    [{ failAt: 1 }, ["identicalCalls.failAt is 1, not a whole number from 2"]],
    [{ failAt: 2.5 }, ["identicalCalls.failAt is 2.5, not a whole number from 2"]],
    [{ remindAt: 1, failAt: 3 }, ["identicalCalls.remindAt is 1, not a whole number from 2"]],
    [{ remindAt: 2.5, failAt: 3 }, ["identicalCalls.remindAt is 2.5, not a whole number from 2"]],
    [
      { failAt: 21 },
      ["identicalCalls.failAt is 21, above maxToolCalls 20: the tool-call limit fails first"],
    ],
  ])("identicalCalls %o → %o", (threshold, problems) => {
    expect(loopPolicyProblems({ identicalCalls: threshold }, 20, tools)).toEqual(problems);
  });

  it("a failAt that is no number is named by its kind, never its text", () => {
    const settings = { identicalCalls: { remindAt: 2, failAt: "x" } } as never;
    expect(loopPolicyProblems(settings, 20, tools)).toEqual([
      "identicalCalls.failAt is a string, not a whole number from 2",
    ]);
  });

  it("failAt equal to maxToolCalls and remindAt one below are allowed", () => {
    expect(
      loopPolicyProblems({ consecutiveErrors: { remindAt: 19, failAt: 20 } }, 20, tools),
    ).toEqual([]);
    expect(
      loopPolicyProblems({ consecutiveErrors: { remindAt: 2, failAt: 3 } }, 20, tools),
    ).toEqual([]);
  });

  it("each threshold is named; the window, the ignored tools and an empty policy too", () => {
    expect(
      loopPolicyProblems(
        { consecutiveErrors: { failAt: 0 }, windowSize: 0, ignoreTools: ["shell-tool"] },
        20,
        tools,
      ),
    ).toEqual([
      "consecutiveErrors.failAt is 0, not a whole number from 2",
      "windowSize is 0, not a whole number from 1",
      "ignoreTools names shell-tool, which is not one of the agent's tools",
    ]);
    expect(loopPolicyProblems({ windowSize: 1.5 }, 20, tools)).toEqual([
      "it declares neither identicalCalls nor consecutiveErrors: it guards nothing",
      "windowSize is 1.5, not a whole number from 1",
    ]);
  });

  it("the config's violations name the agent and resolve its maxToolCalls through the defaults", () => {
    const config = {
      name: "w",
      version: "1",
      defaults: { models: { temperature: 0 }, uncompactedTurns: 5, tools: { maxToolCalls: 4 } },
      agents: {
        "a-agent": {
          model: "m",
          description: "a",
          tools: ["search-tool"],
          loopPolicy: { identicalCalls: { failAt: 5 } },
        },
        "b-agent": {
          model: "m",
          description: "b",
          maxToolCalls: 6,
          loopPolicy: { identicalCalls: { failAt: 5 } },
        },
        "c-agent": { model: "m", description: "c" },
        "d-agent": {
          model: "m",
          description: "d",
          loopPolicy: { identicalCalls: { failAt: 3 }, ignoreTools: ["search-tool"] },
        },
      },
    } as AgentsConfigOf<string>;

    expect(loopPolicyViolations(config)).toEqual([
      {
        code: "limits.loop-policy-invalid",
        message:
          "a-agent: executionLimits.loopPolicy — identicalCalls.failAt is 5, above maxToolCalls 4: the tool-call limit fails first",
        nodes: ["a-agent"],
      },
      {
        code: "limits.loop-policy-invalid",
        message:
          "d-agent: executionLimits.loopPolicy — ignoreTools names search-tool, which is not one of the agent's tools",
        nodes: ["d-agent"],
      },
    ]);
  });
});

describe("#1525: the loop's policy", () => {
  it("resolves the window to maxToolCalls and no ignored tools when unset", () => {
    expect(resolveLoopPolicy({ identicalCalls: { failAt: 3 } }, 20)).toStrictEqual({
      identicalCalls: { failAt: 3 },
      windowSize: 20,
      ignoreTools: [],
    });
    expect(
      resolveLoopPolicy(
        { consecutiveErrors: { remindAt: 2, failAt: 3 }, windowSize: 4, ignoreTools: ["x"] },
        20,
      ),
    ).toStrictEqual({
      consecutiveErrors: { remindAt: 2, failAt: 3 },
      windowSize: 4,
      ignoreTools: ["x"],
    });
  });

  it("is none for no settings or a policy that guards nothing", () => {
    expect(resolveLoopPolicy(undefined, 20)).toBeUndefined();
    expect(resolveLoopPolicy({ windowSize: 3 }, 20)).toBeUndefined();
  });
});

describe("#1525: LimitError.ToolSpin", () => {
  it("an empty one says its plain sentence and defaults its facts", () => {
    const error = new LimitError.ToolSpin({});
    expect(error.message).toBe("an agent's tool loop spun past its loopPolicy");
    expect(error).toMatchObject({
      code: "limit.tool-spin",
      kind: "tool-spin",
      agent: "",
      tool: "",
      reason: ToolSpinReason.IdenticalCall,
      count: 0,
      limit: 0,
      actual: 0,
      path: [],
      key: "agents..loopPolicy.identicalCalls",
    });
    expect(error.usage).toEqual([]);
    expect(error).toBeInstanceOf(LimitError);
  });

  it("names the consecutive-errors threshold in its key", () => {
    const error = new LimitError.ToolSpin({
      agent: "a-agent",
      tool: "t",
      reason: ToolSpinReason.ConsecutiveErrors,
      count: 4,
      failAt: 4,
    });
    expect(error.key).toBe("agents.a-agent.loopPolicy.consecutiveErrors");
    expect(error.message).toBe(
      "a-agent called t 4 times refused or failing in a row; its loopPolicy fails at 4",
    );
  });
});

const key = (tool: string, args: Record<string, unknown>) => ({
  tool,
  argsDigest: argsDigestOf(args),
});

const record = (costUsd: number): UsageRecord => ({
  provider: "p",
  ...ZERO_USAGE,
  caller: "a",
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

const ready = (tool: string, args: Record<string, unknown>): PreparedCall => ({
  tool,
  argsDigest: argsDigestOf(args),
  args,
  from: PreparedFrom.Model,
  kind: "ready",
  shown: args,
});

const moveOf = (calls: readonly { id: string; name: string; args?: Record<string, unknown> }[]) =>
  new AIMessage({
    content: "",
    tool_calls: calls.map((call) => ({
      ...call,
      args: call.args ?? {},
      type: "tool_call" as const,
    })),
  });

const stateOf = (changes: Partial<AgentLoopStateType>): AgentLoopStateType =>
  ({
    usage: [record(1), record(0.5)],
    from: { usage: 1, approvals: 0 },
    flowPath: ["s", "a"],
    move: null,
    prepared: {},
    results: {},
    spinLog: [],
    ...changes,
  }) as AgentLoopStateType;

describe("#1525: identicalCalls on its own", () => {
  const policy = {
    identicalCalls: { remindAt: 2, failAt: 3 },
    windowSize: 2,
    ignoreTools: ["skip-tool"],
  };

  it("counts the matches among the window's latest calls only", () => {
    const x = key("t", { q: "x" });
    const y = key("t", { q: "y" });
    expect(identicalAttemptOf(policy, [], x)).toBe(1);
    expect(identicalAttemptOf(policy, [x, y], x)).toBe(2);
    expect(identicalAttemptOf(policy, [x, y, y], x)).toBe(1);
    expect(identicalAttemptOf(policy, [x, x], x)).toBe(3);
    expect(identicalAttemptOf(policy, [key("u", { q: "x" })], x)).toBe(1);
    expect(identicalAttemptOf({ ...policy, windowSize: 5 }, [x], x)).toBe(2);
  });

  it("leaves a call below remindAt, of an ignored tool, or not ready as it was", () => {
    const site = { state: stateOf({}), agent: "a", spent: [] };
    const call = ready("t", { q: "x" });
    expect(spinChecked(policy, [], call, site)).toBe(call);
    const ignored = ready("skip-tool", { q: "x" });
    const twice = [key("skip-tool", { q: "x" }), key("skip-tool", { q: "x" })];
    expect(spinChecked(policy, twice, ignored, site)).toBe(ignored);
    const invalid: PreparedCall = { ...call, kind: "invalid" };
    expect(spinChecked(policy, [key("t", { q: "x" }), key("t", { q: "x" })], invalid, site)).toBe(
      invalid,
    );
    const noIdentical = { windowSize: 2, ignoreTools: [] };
    expect(spinChecked(noIdentical, [key("t", { q: "x" })], call, site)).toBe(call);
    const noRemind = { ...policy, identicalCalls: { failAt: 3 } };
    expect(spinChecked(noRemind, [key("t", { q: "x" })], call, site)).toBe(call);
  });

  it("answers the call at remindAt, keeping where it came from", () => {
    const site = { state: stateOf({}), agent: "a", spent: [] };
    const call = { ...ready("t", { q: "x" }), remote: { application: "p", executionId: "e" } };
    expect(spinChecked(policy, [key("t", { q: "x" })], call, site)).toEqual({
      tool: "t",
      argsDigest: call.argsDigest,
      args: { q: "x" },
      from: PreparedFrom.Model,
      remote: { application: "p", executionId: "e" },
      kind: "replied",
      message:
        "Not run: this t call repeats an earlier call with the same arguments (2 times in this turn); the earlier result stands.",
      spin: true,
      guides: [
        "You called t with the same arguments 2 times; the call was not run again. Use the result you already have, change the arguments, or answer. One more identical call fails the run.",
      ],
    });
  });

  it("an answered call without a remote execution has no remote", () => {
    const site = { state: stateOf({}), agent: "a", spent: [] };
    const answered = spinChecked(policy, [key("t", { q: "x" })], ready("t", { q: "x" }), site);
    expect(answered).not.toHaveProperty("remote");
    expect(answered.kind).toBe("replied");
  });

  it("the prepare node's check gives a call back as prepared for an agent with no policy", () => {
    const call = ready("t", { q: "x" });
    const site = {
      state: stateOf({}),
      deps: { agent: { name: "a" } } as never,
      ended: {},
      call: { callId: "1", tool: "t", args: { q: "x" } },
      spent: [],
    };
    expect(preparedSpinChecked(site, call)).toBe(call);
  });

  it("fails at failAt with the loop's spend and what this preparing spent", () => {
    const site = { state: stateOf({}), agent: "a", spent: [record(0.25)] };
    const failing = () =>
      spinChecked(
        policy,
        [key("t", { q: "x" }), key("t", { q: "x" })],
        ready("t", { q: "x" }),
        site,
      );
    expect(failing).toThrow(LimitError.ToolSpin);
    try {
      failing();
    } catch (error) {
      expect(error).toMatchObject({
        agent: "a",
        tool: "t",
        count: 3,
        limit: 3,
        path: ["s", "a"],
        spentUsd: 1.75,
      });
      expect((error as LimitError.ToolSpin).usage.map((u) => u.costUsd)).toEqual([0.5, 0.25]);
    }
  });

  it("the earlier calls are the visit's log and the move's calls before this one, prepared", () => {
    const logged: SpinEntry = { ...key("t", { q: "0" }), outcome: "ok" };
    const move = moveOf([
      { id: "1", name: "t", args: { q: "a" } },
      { id: "2", name: "t", args: { q: "b" } },
      { id: "3", name: "t", args: { q: "c" } },
      { id: "4", name: "t", args: { q: "d" } },
    ]);
    const state = stateOf({
      move,
      spinLog: [logged],
      prepared: { "1": ready("t", { q: "a", rewritten: true }) },
    });
    const ended = { "2": ready("t", { q: "b" }) };
    expect(earlierKeysOf(state, ended, { callId: "4", tool: "t", args: { q: "d" } })).toEqual([
      logged,
      key("t", { q: "a", rewritten: true }),
      key("t", { q: "b" }),
    ]);
    expect(earlierKeysOf(state, ended, { callId: "1", tool: "t", args: { q: "a" } })).toEqual([
      logged,
    ]);
  });
});

describe("#1525: consecutiveErrors on its own", () => {
  const stored = (callId: string, status?: ToolDataStatus): StoredToolCall => ({
    callId,
    tool: "t",
    content: "c",
    ...(status === undefined ? {} : { data: { origin: "tool:t", status } }),
  });

  it("each call's outcome: rejected, invalid, a spin, refused, failed, ok", () => {
    const calls = ["1", "2", "3", "4", "5", "6", "7"].map((id) => ({ id, name: "t" }));
    const state = stateOf({
      move: moveOf(calls),
      prepared: {
        "1": ready("t", {}),
        "2": { ...ready("t", {}), kind: "invalid" },
        "3": { ...ready("t", {}), kind: "replied", message: "m", spin: true },
        "4": ready("t", {}),
        "5": ready("t", {}),
        "6": ready("t", {}),
        "7": { ...ready("t", {}), kind: "replied", message: "m" },
      },
      results: {
        "2": stored("2", ToolDataStatus.Error),
        "3": stored("3", ToolDataStatus.Ok),
        "4": stored("4", ToolDataStatus.Refused),
        "5": stored("5", ToolDataStatus.Error),
        "6": stored("6"),
        "7": stored("7", ToolDataStatus.Ok),
      },
    });
    expect(moveEntriesOf(state).map((entry) => entry.outcome)).toEqual([
      "refused",
      "invalid",
      "refused",
      "refused",
      "error",
      "ok",
      "ok",
    ]);
  });

  it("a call with no prepared entry is no entry", () => {
    const state = stateOf({ move: moveOf([{ id: "1", name: "t" }]), prepared: {} });
    expect(moveEntriesOf(state)).toEqual([]);
  });

  it("without consecutiveErrors the results are as stored and the entries are logged", () => {
    const state = stateOf({
      move: moveOf([{ id: "1", name: "t" }]),
      prepared: { "1": ready("t", {}) },
      results: { "1": stored("1", ToolDataStatus.Error) },
    });
    const spins = collectedSpins(
      { identicalCalls: { failAt: 3 }, windowSize: 20, ignoreTools: [] },
      { state, agent: "a", spent: [] },
    );
    expect(spins.results).toEqual(state.results);
    expect(spins.entries).toEqual([{ ...key("t", {}), outcome: "error" }]);
  });

  it("adds the reminder from remindAt on, not to a spin's answer, and fails at failAt", () => {
    const policy = {
      consecutiveErrors: { remindAt: 2, failAt: 4 },
      windowSize: 20,
      ignoreTools: ["skip-tool"],
    };
    const log: SpinEntry[] = [{ ...key("t", {}), outcome: "error" }];
    const state = stateOf({
      spinLog: log,
      move: moveOf([
        { id: "1", name: "t" },
        { id: "2", name: "skip-tool" },
        { id: "3", name: "t" },
      ]),
      prepared: {
        "1": ready("t", {}),
        "2": ready("skip-tool", {}),
        "3": { ...ready("t", {}), kind: "replied", message: "m", spin: true },
      },
      results: {
        "1": { ...stored("1", ToolDataStatus.Error), reminders: ["own"] },
        "2": stored("2", ToolDataStatus.Error),
        "3": stored("3", ToolDataStatus.Refused),
      },
    });
    const spins = collectedSpins(policy, { state, agent: "a", spent: [] });
    expect(spins.results["1"]?.reminders).toEqual([
      "own",
      "t was refused or failed 2 times in a row. Do not retry it the same way: read why it failed, change the arguments or the approach, or answer. 2 more failures in a row fail the run.",
    ]);
    expect(spins.results["2"]?.reminders).toBeUndefined();
    expect(spins.results["3"]?.reminders).toBeUndefined();

    // the ignored tool's own streak is past failAt: it is never counted
    const ignoredLog: SpinEntry[] = [1, 2, 3, 4].map(() => ({
      ...key("skip-tool", {}),
      outcome: "error",
    }));
    expect(() =>
      collectedSpins(policy, {
        state: stateOf({ ...state, spinLog: [...ignoredLog, ...log] }),
        agent: "a",
        spent: [],
      }),
    ).not.toThrow();

    const failing = stateOf({ ...state, spinLog: [...log, ...log] });
    expect(() => collectedSpins(policy, { state: failing, agent: "a", spent: [] })).toThrow(
      LimitError.ToolSpin,
    );
  });

  it("a call with no stored result (rejected) counts but gets no reminder", () => {
    const policy = {
      consecutiveErrors: { remindAt: 2, failAt: 5 },
      windowSize: 20,
      ignoreTools: [],
    };
    const state = stateOf({
      spinLog: [{ ...key("t", {}), outcome: "error" }],
      move: moveOf([{ id: "1", name: "t" }]),
      prepared: { "1": ready("t", {}) },
      results: {},
    });
    const spins = collectedSpins(policy, { state, agent: "a", spent: [] });
    expect(spins.results).toEqual({});
    expect(spins.entries[0]?.outcome).toBe("refused");
  });

  it("an ok entry in the log ends the streak; below remindAt there is no reminder", () => {
    const policy = {
      consecutiveErrors: { remindAt: 2, failAt: 3 },
      windowSize: 20,
      ignoreTools: [],
    };
    const state = stateOf({
      spinLog: [
        { ...key("t", {}), outcome: "error" },
        { ...key("t", {}), outcome: "ok" },
      ],
      move: moveOf([{ id: "1", name: "t" }]),
      prepared: { "1": ready("t", {}) },
      results: { "1": stored("1", ToolDataStatus.Error) },
    });
    expect(collectedSpins(policy, { state, agent: "a", spent: [] }).results["1"]?.reminders).toBe(
      undefined,
    );
    const noRemind = { ...policy, consecutiveErrors: { failAt: 3 } };
    const twice = stateOf({ ...state, spinLog: [{ ...key("t", {}), outcome: "error" }] });
    expect(
      collectedSpins(noRemind, { state: twice, agent: "a", spent: [] }).results["1"]?.reminders,
    ).toBe(undefined);
  });
});
