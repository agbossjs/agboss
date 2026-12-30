import { StepError } from "../../src/core/error-families/step-errors.js";
import { ValidationError } from "../../src/index.js";
import { usd } from "../../src/units/index.js";
/**
 * #1366 (budget-loop shard) — the approval of a tool call at the loop's approval step, each rule on its own over
 * fakes: the interpreter's spend of a free-text reply is the loop's spend from now on (#267 PR 3), what the approver
 * decided is kept by the call's id, a declined call is recorded without running, and a failed ask fails the agent with
 * the loop's spend — a channel's failure with its own cause.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { ChannelSendError } from "../../src/flow/runtime/pause.js";
import { makeApprovalNode } from "../../src/graph/agent-loop/approval-node.js";
import type { A2ACallRecord } from "../../src/flow/runtime/a2a-calls.js";
import { inToolCallFrame } from "../../src/flow/context/frame.js";
import { awaitingApproval } from "../../src/graph/agent-loop/boundary.js";
import { callStepOf, declinedCallRecordOf } from "../../src/graph/agent-loop/call-records.js";
import { asFixture } from "../helpers/as-fixture.js";

vi.mock("../../src/graph/agent-loop/boundary.js", () => ({ awaitingApproval: vi.fn() }));
vi.mock("../../src/graph/agent-loop/call-records.js", () => ({
  callStepOf: vi.fn(() => ({ step: true })),
  declinedCallRecordOf: vi.fn(() => ({ declined: true })),
}));
vi.mock("../../src/flow/runtime/tool-keys.js", () => ({
  toolRecordOf: vi.fn((tool: { name: string }) => ({ name: tool.name, kind: "tool" })),
}));
vi.mock("../../src/flow/context/frame.js", async (original) => ({
  ...(await original<typeof import("../../src/flow/context/frame.js")>()),
  inToolCallFrame: vi.fn((_id: unknown, _services: unknown, work: () => unknown) => work()),
}));

const record = (costUsd: number, caller = "x"): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

const stateOf = () =>
  ({
    runId: "run-1",
    usage: [record(1, "before"), record(0.5, "loop")],
    from: { usage: 1 },
    flowPath: ["a"],
    toolLoopIteration: 0,
    prepared: { c1: { kind: "ready", args: { to: "x" }, shown: { to: "x" }, from: "model" } },
  }) as never;

const call = { callId: "c1", tool: "write-tool", args: { to: "x" } };

function setup(options: { tool?: object | undefined; approval?: object | undefined } = {}) {
  const requestApproval = vi.fn((..._args: unknown[]) =>
    Promise.resolve<Record<string, unknown>>({
      approved: true,
      by: "boss",
      usage: [record(0.25, "interpreter")],
    }),
  );
  const tool = "tool" in options ? options.tool : { name: "write-tool", approval: "ch", input: {} };
  const approval = "approval" in options ? options.approval : { requestApproval };
  const deps = {
    agent: { name: "alpha", tools: tool === undefined ? [] : [tool] },
    budgets: {},
    approval,
  };
  vi.mocked(awaitingApproval).mockReturnValue([call] as never);
  return { node: makeApprovalNode(deps as never), requestApproval, deps };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("#1366: the spend of an approval", () => {
  it("the interpreter's calls are the loop's spend; what was decided is kept by the call's id", async () => {
    const { node, requestApproval } = setup();

    const out = await node(stateOf(), { signal: new AbortController().signal });

    // strictly: a reason or arguments the approver did not give are no keys with `undefined`
    expect(out).toStrictEqual({
      decisions: { c1: { approved: true, by: "boss" } },
      usage: [record(0.25, "interpreter")],
    });
    const [ask, agent, tool, signal] = requestApproval.mock.calls[0] ?? [];
    expect(ask).toEqual({
      callId: "c1",
      tool: "write-tool",
      arguments: { to: "x" },
      summary: expect.stringContaining("call write-tool with"),
    });
    expect(agent).toBe("alpha");
    expect(tool).toMatchObject({ name: "write-tool" });
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("#1295c: the approver is shown the call's arguments as they were prepared (masked), never the model's own", async () => {
    const { node, requestApproval } = setup();
    const masked = {
      ...(stateOf() as object),
      prepared: {
        c1: { kind: "ready", args: { to: "alice@example.com" }, shown: { to: "<email:7f3a91>" } },
      },
    } as never;
    vi.mocked(awaitingApproval).mockReturnValue([
      { ...call, args: { to: "alice@example.com" } },
    ] as never);

    await node(masked, undefined);

    const [ask] = requestApproval.mock.calls[0] ?? [];
    expect(ask).toMatchObject({ arguments: { to: "<email:7f3a91>" } });
    expect(JSON.stringify(ask)).not.toContain("alice@example.com");
  });

  it("the reason and the arguments the approver gave are kept, and nothing the approver did not give", async () => {
    const { node, requestApproval } = setup();
    requestApproval.mockResolvedValue({
      approved: true,
      by: "boss",
      reason: "fine",
      overrideInput: { to: "y" },
      usage: [],
    });

    const out = await node(stateOf(), undefined);

    expect(out.decisions).toEqual({
      c1: { approved: true, by: "boss", reason: "fine", overrideInput: { to: "y" } },
    });
    expect(out.usage).toEqual([]);
  });

  it.each([
    ["the tool's name", {}, "service:sms", "tool:write-tool"],
    ["the tool's own cost caller", { costCaller: "rag:desk" }, "service:sms", "rag:desk"],
    ["the caller the spend names itself", {}, "pii:policy", "pii:policy"],
  ])(
    "#1609: what the ask's code pays is tallied at once and is the loop's, under %s",
    async (_name, extra, given, caller) => {
      const { deps, node } = setup({
        tool: { name: "write-tool", approval: "ch", input: {}, ...extra },
      });
      const tally = vi.fn((records: readonly UsageRecord[]) => records);
      Object.assign(deps.budgets, { tally });
      vi.mocked(inToolCallFrame).mockImplementationOnce((_id, services, work) => {
        services.reportUsage?.(record(0.5, given));
        return work();
      });

      const out = await node(stateOf(), undefined);

      expect(tally).toHaveBeenCalledExactlyOnceWith([record(0.5, caller)], ["a"]);
      expect(out.usage).toEqual([record(0.5, caller), record(0.25, "interpreter")]);
    },
  );

  it("#1609: what the ask's code pays is the loop's where nobody is asked after all", async () => {
    const { deps, node } = setup({ approval: undefined });
    Object.assign(deps.budgets, { tally: (records: readonly UsageRecord[]) => records });
    vi.mocked(inToolCallFrame).mockImplementationOnce((_id, services, work) => {
      services.reportUsage?.(record(0.5, "pii:policy"));
      return work();
    });

    expect(await node(stateOf(), undefined)).toStrictEqual({ usage: [record(0.5, "pii:policy")] });
  });

  it("#1609: the calls the ask's code makes to other agents are recorded with the visit", async () => {
    const { node } = setup();
    const made = asFixture<A2ACallRecord>({ agent: "pager-agent" });
    vi.mocked(inToolCallFrame).mockImplementationOnce((_id, services, work) => {
      services.recordA2ACall?.(made);
      return work();
    });

    expect((await node(stateOf(), undefined)).a2aCalls).toEqual([made]);
  });

  it("a declined call never runs: its record is made here, and what the interpreter cost is still the loop's", async () => {
    const { node, requestApproval } = setup();
    requestApproval.mockResolvedValue({
      approved: false,
      by: "boss",
      usage: [record(0.25, "interpreter")],
    });

    const out = await node(stateOf(), undefined);

    expect(out).toMatchObject({
      decisions: { c1: { approved: false, by: "boss" } },
      usage: [record(0.25, "interpreter")],
      callRecords: { c1: { declined: true } },
    });
    expect(vi.mocked(callStepOf).mock.calls[0]?.[1]).toBe("c1");
    expect(vi.mocked(callStepOf).mock.calls[0]?.[3]).toBe("alpha");
    expect(vi.mocked(declinedCallRecordOf).mock.calls[0]?.[0]).toEqual({ step: true });
    expect(vi.mocked(declinedCallRecordOf).mock.calls[0]?.[1]).toEqual({ to: "x" });
    expect(vi.mocked(declinedCallRecordOf).mock.calls[0]?.[2]).toBeInstanceOf(Date);
  });

  it("an approved call has no record made here", async () => {
    const { node } = setup();

    const out = await node(stateOf(), undefined);

    expect("callRecords" in out).toBe(false);
    expect(declinedCallRecordOf).not.toHaveBeenCalled();
  });
});

describe("#1366: no one is asked", () => {
  it("a call that waits for no approval asks nobody", async () => {
    const { node, requestApproval } = setup();
    vi.mocked(awaitingApproval).mockReturnValue([]);

    expect(await node(stateOf(), undefined)).toEqual({});
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("an agent with no approval to ask asks nobody", async () => {
    const { node } = setup({ approval: undefined });

    expect(await node(stateOf(), undefined)).toEqual({});
  });

  it("a tool with no channel, or no tool of that name, asks nobody", async () => {
    const noChannel = setup({ tool: { name: "write-tool", input: {} } });
    const noTool = setup({ tool: undefined });

    expect(await noChannel.node(stateOf(), undefined)).toEqual({});
    expect(await noTool.node(stateOf(), undefined)).toEqual({});
    expect(noChannel.requestApproval).not.toHaveBeenCalled();
    expect(noTool.requestApproval).not.toHaveBeenCalled();
  });
});

describe("#1366: a failed ask fails the agent with the loop's spend", () => {
  it("a channel that could not send: its own cause, the loop's spend", async () => {
    const { node, requestApproval } = setup();
    const cause = new Error("smtp down");
    requestApproval.mockRejectedValue(new ChannelSendError("mail", cause));

    const failure = await node(stateOf(), undefined).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(StepError.Agent);
    expect((failure as StepError.Agent).cause).toBe(cause);
    expect((failure as StepError.Agent).usage).toEqual([record(0.5, "loop")]);
  });

  it("any other failure of an approval rises as it is, a validation of the decision too", async () => {
    const { node, requestApproval } = setup();
    const invalid = new ValidationError.DtoInvalid({
      dto: "Decision",
      issues: [{ path: "by", reason: "Required" }],
    });
    requestApproval.mockRejectedValue(invalid);

    await expect(node(stateOf(), undefined)).rejects.toBe(invalid);

    requestApproval.mockRejectedValue(new Error("broke"));
    await expect(node(stateOf(), undefined)).rejects.toThrow("broke");
  });
});

describe("#1356: a call is asked about only when it was prepared as ready", () => {
  it.each([
    ["none", undefined],
    ["invalid", { kind: "invalid", args: {}, from: "model" }],
    ["refused", { kind: "refused", args: {}, from: "model" }],
  ])(
    "a call prepared as %s is a TypeError that names it, and nobody is asked",
    async (_why, prepared) => {
      const { node, requestApproval } = setup();
      const state = {
        ...(stateOf() as object),
        prepared: prepared === undefined ? {} : { c1: prepared },
      } as never;

      const failure = await node(state, undefined).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(TypeError);
      expect((failure as Error).message).toBe("tool call c1 is not ready");
      expect(requestApproval).not.toHaveBeenCalled();
    },
  );
});
