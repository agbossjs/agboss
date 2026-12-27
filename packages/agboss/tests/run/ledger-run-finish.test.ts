import { usd } from "../../src/units/index.js";
/**
 * #1366 (ledger-run shard) — what finishing a run writes, each rule on its own over fakes: the turn's cost and its
 * status, the spend of the loops a pause leaves going to the ledger at once and once, the strategies' spend of a
 * finished turn, and the end a graph without a finish is refused.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { AGBossError } from "../../src/core/errors.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { CostReport, CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { NOT_HIDDEN } from "../../src/pii/hidden-on-failure.js";
import { finishLine } from "../../src/flow/runtime/history.js";
import { endOf, finishRun, outcomeOf } from "../../src/run/finish.js";
import { writtenTurnOf, standingInterruptOf } from "../../src/run/written-turn.js";
import { isWaiting, pausedLoopsOf } from "../../src/run/paused.js";
import { openPausesOf, waitingPausesOf } from "../../src/run/waiting-pauses.js";
import { maskedFinishOutput } from "../../src/pii/final-output-mask.js";

vi.mock("../../src/run/paused.js", async (original) => ({
  ...(await original<typeof import("../../src/run/paused.js")>()),
  isWaiting: vi.fn(),
  pausedLoopsOf: vi.fn(),
}));
vi.mock("../../src/pii/final-output-mask.js", async (original) => {
  const real = await original<typeof import("../../src/pii/final-output-mask.js")>();
  return { ...real, maskedFinishOutput: vi.fn(real.maskedFinishOutput) };
});
vi.mock("../../src/run/waiting-pauses.js", async (original) => ({
  ...(await original<typeof import("../../src/run/waiting-pauses.js")>()),
  openPausesOf: vi.fn(),
  waitingPausesOf: vi.fn(),
}));

const record = (costUsd: number, caller = "agent:a"): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

const stateOf = (changes: Record<string, unknown> = {}) =>
  ({
    start: "chat",
    startInput: { text: "hi" },
    startedVersion: "",
    path: ["chat", "alpha"],
    usage: [record(0.5)],
    finish: "done",
    output: { text: "ok" },
    scope: { s: 1 },
    outdatedValues: { o: 1 },
    lastError: { e: 1 },
    launches: [{ l: 1 }],
    children: [{ c: 1 }],
    handledErrors: [{ h: 1 }],
    compensations: [{ k: 1 }],
    toolCalls: [{ t: 1 }],
    actionCalls: [{ a: 1 }],
    a2aCalls: [{ p: 1 }],
    fileTranscripts: { "k:m:1:p": "text" },
    stepRecords: [{ r: 1 }],
    contexts: {},
    ...changes,
  }) as never;

const setup = (options: { paused?: boolean; compacted?: unknown; pause?: boolean } = {}) => {
  const append = vi.fn(() => Promise.resolve({ id: "turn-new" }));
  const completeIfStatus = vi.fn((_id: string, _expected: string) => Promise.resolve(true));
  const completeUnlessInterrupted = vi.fn((..._write: unknown[]) => Promise.resolve(true));
  const recorded = vi.fn(() => Promise.resolve());
  const pauses = { name: "pauses" };
  const checkpointer = { name: "saver" };
  const graph = { name: "graph" };
  const ctx = {
    deps: {
      config: { version: "9.9.9" },
      graph: { nodes: new Map() }, // no finish node declared: the stored output stays as it is (#1301)
      turns: { append, completeIfStatus, completeUnlessInterrupted },
      ...(options.pause === false ? {} : { pause: { pauses, checkpointer } }),
    },
    graph,
    base: { runId: "run-1", tenantId: "tenant-1", threadId: "thread-1", task: "the task" },
    runId: "run-1",
    budgetUsd: 2,
    record: recorded,
    recorded: [] as UsageRecord[],
    takenPauseIds: new Set(["taken"]),
    callbacks: [],
    compacted: options.compacted,
  };
  vi.mocked(isWaiting).mockResolvedValue(options.paused === true);
  return {
    ctx: ctx as never,
    raw: ctx,
    append,
    completeIfStatus,
    completeUnlessInterrupted,
    recorded,
    pauses,
    checkpointer,
    graph,
  };
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe("#1366: a finished run's turn", () => {
  it("is answered with its finish line, its path and the cost of its spend", async () => {
    const { ctx, append } = setup();

    const out = await finishRun(ctx, stateOf());

    expect(append).toHaveBeenCalledWith({
      runId: "run-1",
      tenantId: "tenant-1",
      threadId: "thread-1",
      task: "the task",
      replyWith: finishLine("done", { text: "ok" }),
      status: "answered",
      stopReason: "",
      route: ["chat", "alpha"],
      steps: [],
      costUsd: usd(0.5),
    });
    expect(out).toEqual({
      status: ExecutionStatus.Finished,
      start: "chat",
      startInput: { text: "hi" },
      contexts: {},
      path: ["chat", "alpha"],
      budgetUsd: 2,
      cost: CostReport.fromUsage([record(0.5)]),
      threadId: "thread-1",
      tenantId: "tenant-1",
      turnId: "turn-new",
      runId: "run-1",
      startedVersion: "9.9.9",
      data: {
        scope: { s: 1 },
        outdatedValues: { o: 1 },
        lastError: { e: 1 },
        launches: [{ l: 1 }],
        children: [{ c: 1 }],
        handledErrors: [{ h: 1 }],
        compensations: [{ k: 1 }],
        toolCalls: [{ t: 1 }],
        actionCalls: [{ a: 1 }],
        a2aCalls: [{ p: 1 }],
        fileTranscripts: { "k:m:1:p": "text" },
        steps: [{ r: 1 }],
      },
      finish: "done",
      output: { text: "ok" },
      pending: [],
    });
    expect(Object.keys(out)).not.toContain("compacted");
    expect(Object.keys(out)).not.toContain("traceUrl");
  });

  it("#1586: the data holds no transcriptions when the run made none: the key is absent, as in a run stored before them", async () => {
    const { ctx } = setup();

    const out = await finishRun(ctx, stateOf({ fileTranscripts: {} }));

    expect(out.data).toMatchObject({ actionCalls: [{ a: 1 }], a2aCalls: [{ p: 1 }] });
    expect("fileTranscripts" in out.data).toBe(false);
  });

  it("is completed, not appended, when it had a record while it ran", async () => {
    const { ctx, append, completeIfStatus, completeUnlessInterrupted } = setup();

    const out = await finishRun(ctx, stateOf(), "turn-running");

    expect(append).not.toHaveBeenCalled();
    expect(completeIfStatus).not.toHaveBeenCalled(); // a finish is written only while no stop or cancel is marked (#1341b)
    expect(completeUnlessInterrupted).toHaveBeenCalledWith(
      "turn-running",
      expect.objectContaining({ status: "answered", costUsd: usd(0.5) }),
      undefined,
      undefined, // under no lease of its own (#1850)
    );
    expect(out.turnId).toBe("turn-running");
  });

  it("a finish a stop or cancel mark refuses is not recorded: the run ends as the mark", async () => {
    const { ctx, completeUnlessInterrupted } = setup();
    completeUnlessInterrupted.mockResolvedValueOnce(false);

    await expect(finishRun(ctx, stateOf(), "turn-running")).rejects.toBeInstanceOf(AGBossError);
  });

  it("a stop or cancel mark that stands before the finish is written is the end of the run: nothing is written", async () => {
    const { ctx, raw, append, completeIfStatus, completeUnlessInterrupted } = setup();
    const mark = new Error("stopped by its mark");
    Object.assign(raw.deps, { compensation: { interrupted: vi.fn(() => Promise.resolve(mark)) } });

    await expect(finishRun(ctx, stateOf())).rejects.toBe(mark);
    await expect(finishRun(ctx, stateOf(), "turn-running")).rejects.toBe(mark);

    expect(append).not.toHaveBeenCalled();
    expect(completeIfStatus).not.toHaveBeenCalled();
    expect(completeUnlessInterrupted).not.toHaveBeenCalled();
  });

  it("a run with a compensation seam that knows no mark, or none standing, is written like every other", async () => {
    const bare = setup();
    Object.assign(bare.raw.deps, { compensation: {} });
    const clear = setup();
    Object.assign(clear.raw.deps, {
      compensation: { interrupted: vi.fn(() => Promise.resolve(undefined)) },
    });

    await finishRun(bare.ctx, stateOf());
    await finishRun(clear.ctx, stateOf());

    expect(bare.append).toHaveBeenCalledOnce();
    expect(clear.append).toHaveBeenCalledOnce();
  });

  it("a mark that comes between the look and the write ends the run as the mark; with none to name it, as a refusal that says why", async () => {
    const marked = setup();
    const mark = new Error("cancelled by its mark");
    Object.assign(marked.raw.deps, {
      compensation: {
        interrupted: vi
          .fn<() => Promise<Error | undefined>>()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(mark),
      },
    });
    marked.completeUnlessInterrupted.mockResolvedValueOnce(false);
    const unnamed = setup();
    Object.assign(unnamed.raw.deps, { compensation: {} });
    unnamed.completeUnlessInterrupted.mockResolvedValueOnce(false);
    const absent = setup();
    absent.completeUnlessInterrupted.mockResolvedValueOnce(false);

    await expect(finishRun(marked.ctx, stateOf(), "turn-running")).rejects.toBe(mark);
    const refusal = await finishRun(unnamed.ctx, stateOf(), "turn-running").catch(
      (error: unknown) => error,
    );
    const absentRefusal = await finishRun(absent.ctx, stateOf(), "turn-running").catch(
      (error: unknown) => error,
    );

    // handed over, never a failure: a failure would undo what a stop leaves as it is (#1152)
    for (const one of [refusal, absentRefusal]) {
      expect(one).toBeInstanceOf(ExecutionLeaseLostError);
      expect(((one as Error).cause as Error).message).toBe(
        "execution run-1 is being stopped or cancelled: its finish is not recorded over the request",
      );
    }
  });

  it("#1850: the write names the root's lease, so that a holder that lost it is refused; a run under no lease names none", async () => {
    const held = setup();
    const leave = vi.fn();
    const enterStep = vi.fn(() => Promise.resolve(leave));
    const lease = {
      ...{ leaseExecutionId: "run-1", token: 7, holderInstanceId: "instance-1" },
      enterStep,
    };
    Object.assign(held.raw.deps, { lease });
    const free = setup();

    await finishRun(held.ctx, stateOf(), "turn-running");
    await finishRun(free.ctx, stateOf(), "turn-running");

    const own = { token: 7, holderInstanceId: "instance-1" };
    expect(held.completeUnlessInterrupted.mock.calls[0]?.slice(2)).toEqual([undefined, own]);
    expect(free.completeUnlessInterrupted.mock.calls[0]?.slice(2)).toEqual([undefined, undefined]);
  });

  it("#1152: a mark nobody can read: the look before the write goes on to the write, a refused write is handed over with the store's error", async () => {
    const failure = new Error("connection reset");
    const compensation = { interrupted: () => Promise.reject(failure) };
    const written = setup();
    Object.assign(written.raw.deps, { compensation });
    const refused = setup();
    Object.assign(refused.raw.deps, { compensation });
    refused.completeUnlessInterrupted.mockResolvedValueOnce(false);

    await finishRun(written.ctx, stateOf(), "turn-running");
    expect(written.completeUnlessInterrupted).toHaveBeenCalledOnce();
    const refusal = await finishRun(refused.ctx, stateOf(), "turn-running").catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(ExecutionLeaseLostError);
    expect((refusal as Error).cause).toBe(failure);
  });

  it("writes the finish line through the observability mask of the workflow's PII, none without", async () => {
    const masked = setup();
    const mask = {
      value: vi.fn((value: unknown) => Promise.resolve({ masked: value })),
    };
    Object.assign(masked.raw.deps, { pii: { observability: mask } });
    const plain = setup();

    await finishRun(masked.ctx, stateOf());
    await finishRun(plain.ctx, stateOf());

    expect(masked.append).toHaveBeenCalledWith(
      expect.objectContaining({ replyWith: finishLine("done", { masked: { text: "ok" } }) }),
    );
    expect(plain.append).toHaveBeenCalledWith(
      expect.objectContaining({ replyWith: finishLine("done", { text: "ok" }) }),
    );
  });

  it("keeps the version it started on, else the application's", async () => {
    const { ctx } = setup();

    const kept = await finishRun(ctx, stateOf({ startedVersion: "1.2.3" }));

    expect(kept.startedVersion).toBe("1.2.3");
  });

  it("says what the compactions did, only when they did", async () => {
    const compacted = [
      { memory: "c", fromTurn: 1, toTurn: 2, summaries: 1, summaryQueueLength: 3 },
    ];

    const did = await finishRun(setup({ compacted }).ctx, stateOf());
    const none = await finishRun(setup({ compacted: [] }).ctx, stateOf());

    expect(did.compacted).toEqual(compacted);
    expect(Object.keys(none)).not.toContain("compacted");
  });

  it("carries where its request came from and where its trace is (#1324f)", async () => {
    const { ctx, raw } = setup();
    Object.assign(raw.deps, {
      tracing: { traceUrl: (ctx: { threadId: string }) => `https://trace/${ctx.threadId}` },
    });
    const state = stateOf({ contexts: { mesh: { trusted: { origin: { application: "peer" } } } } });

    const out = await finishRun(ctx, state);

    expect(out.data).toMatchObject({ origin: { application: "peer" } });
    expect(out.traceUrl).toBe("https://trace/thread-1");
  });

  it("a request that came from no trusted peer, or through no mesh, carries no origin", async () => {
    const untrusted = setup();
    const unmeshed = setup();

    const first = await finishRun(untrusted.ctx, stateOf({ contexts: { mesh: {} } }));
    const second = await finishRun(unmeshed.ctx, stateOf({ contexts: {} }));

    expect(Object.keys(first.data)).not.toContain("origin");
    expect(Object.keys(second.data)).not.toContain("origin");
  });

  it("is refused when its graph stopped at no finish and waits for nothing: never recorded as answered", async () => {
    const { ctx, append } = setup();

    const failure = await finishRun(ctx, stateOf({ finish: "" })).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(AGBossError);
    expect((failure as Error).message).toBe(
      "execution run-1 stopped at no finish node and waits for nothing: its graph did not end — a framework bug; the run is failed, not recorded as answered",
    );
    expect(append).not.toHaveBeenCalled();
  });

  it("without a pause seam never asks whether it waits", async () => {
    const { ctx } = setup({ pause: false });

    const out = await finishRun(ctx, stateOf());

    expect(isWaiting).not.toHaveBeenCalled();
    expect(out.pending).toEqual([]);
  });

  it("persists unrecorded spend and reads tree lost spend before finalizing the cost", async () => {
    const { ctx, raw, recorded } = setup();
    const left = record(0.1, "left");
    const lost = record(0.2, "lost");
    const saveIfAbsentInTree = vi.fn(() => Promise.resolve(true));
    const findByIdInTree = vi.fn((_tree: unknown, key: string) =>
      Promise.resolve(
        key === "@agboss/lost-spend/0"
          ? JSON.stringify({ executionId: "run-1", usage: [lost] })
          : undefined,
      ),
    );
    Object.assign(raw, { made: { notIn: () => [left] } });
    Object.assign(raw.deps, {
      compensation: { trees: { saveIfAbsentInTree, findByIdInTree } },
    });

    const out = await finishRun(ctx, stateOf());

    expect(recorded).toHaveBeenCalledWith([]);
    expect(saveIfAbsentInTree).toHaveBeenCalledWith(
      { tenantId: "tenant-1", rootExecutionId: "run-1" },
      "@agboss/lost-spend/0",
      expect.stringContaining("left"),
    );
    expect(findByIdInTree).toHaveBeenCalledWith(
      { tenantId: "tenant-1", rootExecutionId: "run-1" },
      "@agboss/lost-spend/0",
    );
    expect(out.cost.totalUsd).toBeCloseTo(0.8);
  });
});

describe("#1366: a paused run", () => {
  const paused = (usage: readonly UsageRecord[]) => {
    const made = setup({ paused: true });
    const isOpen = vi.fn();
    const pending = [{ step: "alpha-agent", pauseId: "p1" }];
    vi.mocked(waitingPausesOf).mockResolvedValue(pending as never);
    vi.mocked(openPausesOf).mockResolvedValue(isOpen);
    vi.mocked(pausedLoopsOf).mockResolvedValue([{ usage }] as never);
    return { ...made, isOpen, pending };
  };

  it("writes the spend of its paused loops to the ledger now, once: not what is recorded already", async () => {
    const made = paused([record(0.25, "loop"), record(0.5)]);
    made.raw.recorded.push(record(0.5));

    await finishRun(made.ctx, stateOf({ finish: "" }));

    expect(made.recorded).toHaveBeenCalledOnce();
    expect(made.recorded).toHaveBeenCalledWith([record(0.25, "loop"), record(0.5)]);
  });

  it("reads its waiting pauses, the open ones it did not take, and the loops they wait in", async () => {
    const made = paused([]);

    await finishRun(made.ctx, stateOf({ finish: "" }));

    const tree = { tenantId: "tenant-1", runId: "run-1" };
    expect(isWaiting).toHaveBeenCalledWith(made.graph, tree);
    expect(waitingPausesOf).toHaveBeenCalledWith(made.graph, made.pauses, tree);
    expect(openPausesOf).toHaveBeenCalledWith(made.pauses, tree, { taken: new Set(["taken"]) });
    expect(pausedLoopsOf).toHaveBeenCalledWith(made.graph, made.checkpointer, tree, made.isOpen);
  });

  it("is paused with its spend so far, waits where its pause is and has no finish; no memory is updated", async () => {
    const made = paused([record(0.25, "loop")]);

    const out = await finishRun(made.ctx, stateOf({ finish: "" }), "turn-running");

    expect(made.completeIfStatus).toHaveBeenCalledWith("turn-running", "running", {
      replyWith: "",
      status: "paused",
      stopReason: "waiting for approval",
      route: ["chat", "alpha"],
      steps: [],
      costUsd: usd(0.75),
    });
    expect(out.status).toBe(ExecutionStatus.Paused);
    expect(out.path).toEqual(["chat", "alpha", "alpha-agent"]);
    expect(out.pending).toEqual(made.pending);
    expect(out.cost).toEqual(CostReport.fromUsage([record(0.5), record(0.25, "loop")]));
    expect(Object.keys(out)).not.toContain("finish");
    expect(Object.keys(out)).not.toContain("output");
  });

  it("a paused run that has a finish set still reports none and an empty reply", async () => {
    const made = paused([]);

    const out = await finishRun(made.ctx, stateOf(), "tt");

    expect(made.completeIfStatus).toHaveBeenCalledWith(
      "tt",
      "running",
      expect.objectContaining({ replyWith: "", status: "paused" }),
    );
    expect(Object.keys(out)).not.toContain("finish");
  });

  it("a record that still says paused, of a pass that rests again, is written too", async () => {
    const made = paused([]);
    made.completeIfStatus.mockImplementation((_id, expected) =>
      Promise.resolve(expected === "paused"),
    );

    const out = await finishRun(made.ctx, stateOf({ finish: "" }), "t");

    expect(out.status).toBe(ExecutionStatus.Paused);
    expect(made.completeIfStatus.mock.calls.map(([, expected]) => expected)).toEqual([
      "running",
      "paused",
    ]);
  });

  it("a record an answer moved from paused to running between the two questions is written all the same", async () => {
    const made = paused([]);
    let record = "paused";
    made.completeIfStatus.mockImplementation((_id, expected) => {
      const isWritten = expected === record;
      // an answer on another instance marks the record right after the first question
      record = "running";
      return Promise.resolve(isWritten);
    });

    const out = await finishRun(made.ctx, stateOf({ finish: "" }), "t");

    expect(out.status).toBe(ExecutionStatus.Paused);
  });

  it("over a tree that ended meanwhile a rest is refused: the run is handed over, nothing is written", async () => {
    const made = paused([]);
    made.completeIfStatus.mockResolvedValue(false);

    const failure = await finishRun(made.ctx, stateOf({ finish: "" }), "t").catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ExecutionLeaseLostError);
    expect((failure as ExecutionLeaseLostError).rootExecutionId).toBe("run-1");
    expect(((failure as Error).cause as Error).message).toBe(
      "execution run-1 ended meanwhile: its pause is not recorded over its end",
    );
  });

  it("a holder whose lease ran out writes no rest", async () => {
    const made = paused([]);
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "run-1" });
    const assertHeld = vi.fn(() => {
      throw lost;
    });
    Object.assign(made.raw.deps, { lease: { assertHeld } });

    await expect(finishRun(made.ctx, stateOf({ finish: "" }), "t")).rejects.toBe(lost);
    expect(made.completeIfStatus).not.toHaveBeenCalled();
  });

  it("with no pending pause its path is the visited one", async () => {
    const made = paused([]);
    vi.mocked(waitingPausesOf).mockResolvedValue([]);

    const out = await finishRun(made.ctx, stateOf({ finish: "" }), "t");

    expect(out.path).toEqual(["chat", "alpha"]);
  });

  it("a run that waits for nothing is not paused: its spend is the state's", async () => {
    const made = setup({ paused: false });

    await finishRun(made.ctx, stateOf());

    expect(made.recorded).not.toHaveBeenCalled();
    expect(waitingPausesOf).not.toHaveBeenCalled();
  });
});

describe("#1366: the turn's outcome and the end a result reports", () => {
  it("a run that ended is answered with its finish line and the cost of its spend", async () => {
    expect(await outcomeOf(stateOf(), [record(0.5), record(0.25)], false)).toEqual({
      replyWith: finishLine("done", { text: "ok" }),
      status: "answered",
      stopReason: "",
      route: ["chat", "alpha"],
      steps: [],
      costUsd: usd(0.75),
    });
  });

  it("the finish's output is stored as its declared fields keep it when the fields are given: the line holds the stored one", async () => {
    const graph = { nodes: new Map() };
    const mask = { mask: true } as never;
    vi.mocked(maskedFinishOutput).mockReturnValueOnce({ stored: true });

    const withFields = await outcomeOf(stateOf(), [], false, undefined, { graph, mask });
    const without = await outcomeOf(stateOf(), [], false);

    expect(maskedFinishOutput).toHaveBeenCalledOnce();
    expect(maskedFinishOutput).toHaveBeenCalledWith(graph, "done", { text: "ok" }, mask);
    expect(withFields.replyWith).toBe(finishLine("done", { stored: true }));
    expect(without.replyWith).toBe(finishLine("done", { text: "ok" }));
  });

  it("a paused run has no reply and says what it waits for", async () => {
    expect(await outcomeOf(stateOf(), [record(0.5)], true)).toEqual({
      replyWith: "",
      status: "paused",
      stopReason: "waiting for approval",
      route: ["chat", "alpha"],
      steps: [],
      costUsd: usd(0.5),
    });
  });

  it("a run with no finish has no reply, whatever its output", async () => {
    const out = await outcomeOf(stateOf({ finish: "" }), [], false);

    expect(out.replyWith).toBe("");
    expect(out.status).toBe("answered");
    expect(out.stopReason).toBe("");
  });

  it("a finish and its output are reported for a run that ended, never for a paused one or one with no finish", () => {
    expect(endOf(stateOf(), false)).toEqual({ finish: "done", output: { text: "ok" } });
    expect(endOf(stateOf(), true)).toEqual({});
    expect(endOf(stateOf({ finish: "" }), false)).toEqual({});
  });

  it("hides the finish output when the observability mask rejects", async () => {
    const mask = { value: vi.fn(() => Promise.reject(new Error("mask down"))) };

    const out = await outcomeOf(stateOf(), [], false, mask as never);

    expect(out.replyWith).toBe(finishLine("done", NOT_HIDDEN));
  });
});

describe("writtenTurnOf retry and standingInterruptOf edges", () => {
  const outcome = {
    replyWith: "ok",
    status: "answered" as const,
    stopReason: "",
    route: [],
    steps: [],
    costUsd: usd(0),
  };

  it("returns undefined from standingInterruptOf when compensation or interrupted is absent or throws", async () => {
    expect(await standingInterruptOf(setup().ctx)).toBeUndefined();
    const withEmptyComp = setup();
    Object.assign(withEmptyComp.raw.deps, { compensation: {} });
    expect(await standingInterruptOf(withEmptyComp.ctx)).toBeUndefined();
    const withThrowing = setup();
    Object.assign(withThrowing.raw.deps, {
      compensation: { interrupted: () => Promise.reject(new Error("down")) },
    });
    expect(await standingInterruptOf(withThrowing.ctx)).toBeUndefined();
  });

  it("rethrows handed-over errors immediately without retrying", async () => {
    const made = setup();
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "run-1" });
    made.completeUnlessInterrupted.mockRejectedValueOnce(lost);

    await expect(
      writtenTurnOf(made.ctx, outcome, { existingTurnId: "t1", paused: false }),
    ).rejects.toBe(lost);
    expect(made.completeUnlessInterrupted).toHaveBeenCalledTimes(1);
  });

  it("succeeds on retry when first write rejects after commit", async () => {
    const made = setup();
    made.completeUnlessInterrupted
      .mockRejectedValueOnce(new Error("lost ack"))
      .mockResolvedValueOnce(true);

    const id = await writtenTurnOf(made.ctx, outcome, { existingTurnId: "t1", paused: false });

    expect(id).toBe("t1");
    expect(made.completeUnlessInterrupted).toHaveBeenCalledTimes(2);
  });

  it("checks the stored record when retry also rejects and accepts answered", async () => {
    const made = setup();
    const byIds = vi.fn(() => Promise.resolve([{ status: "answered" }]));
    Object.assign(made.raw.deps.turns, { byIds });
    made.completeUnlessInterrupted
      .mockRejectedValueOnce(new Error("lost ack"))
      .mockRejectedValueOnce(new Error("still down"));

    const id = await writtenTurnOf(made.ctx, outcome, { existingTurnId: "t1", paused: false });

    expect(id).toBe("t1");
    expect(byIds).toHaveBeenCalledWith(["t1"]);
  });

  it("throws refusedFinishOf when retry returns false and record is not answered", async () => {
    const made = setup();
    const byIds = vi.fn(() => Promise.resolve([{ status: "running" }]));
    Object.assign(made.raw.deps.turns, { byIds });
    made.completeUnlessInterrupted
      .mockRejectedValueOnce(new Error("lost ack"))
      .mockResolvedValueOnce(false);

    const failure = await writtenTurnOf(made.ctx, outcome, {
      existingTurnId: "t1",
      paused: false,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ExecutionLeaseLostError);
    expect(byIds).toHaveBeenCalledWith(["t1"]);
  });

  it("rethrows original error when retry rejects and record is not answered", async () => {
    const made = setup();
    const byIds = vi.fn(() => Promise.resolve([undefined]));
    Object.assign(made.raw.deps.turns, { byIds });
    const original = new Error("original write error");
    made.completeUnlessInterrupted
      .mockRejectedValueOnce(original)
      .mockRejectedValueOnce(new Error("retry error"));

    await expect(
      writtenTurnOf(made.ctx, outcome, { existingTurnId: "t1", paused: false }),
    ).rejects.toBe(original);
  });

  it("wraps byIds failures in ExecutionLeaseLostError with rootExecutionId and cause", async () => {
    const made = setup();
    const storeError = new Error("read failed");
    const byIds = vi.fn(() => Promise.reject(storeError));
    Object.assign(made.raw.deps.turns, { byIds });
    made.completeUnlessInterrupted
      .mockRejectedValueOnce(new Error("lost ack"))
      .mockRejectedValueOnce(new Error("retry error"));

    const failure = await writtenTurnOf(made.ctx, outcome, {
      existingTurnId: "t1",
      paused: false,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ExecutionLeaseLostError);
    expect((failure as ExecutionLeaseLostError).rootExecutionId).toBe("run-1");
    expect((failure as Error).cause).toBe(storeError);
  });
});
