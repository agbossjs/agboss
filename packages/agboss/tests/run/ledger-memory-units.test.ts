import { usd } from "../../src/units/index.js";
/**
 * #1366 (ledger-memory shard) — the spend of a thread's memory, each rule on its own over fakes: the strategies'
 * update after a finished turn (#844), the compactions before a new execution (#120), the masking and the store
 * of a compaction.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keptHistoryOf, memoryPlanOf } from "../../src/memory/plan.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { compactDue } from "../../src/run/compaction.js";
import { memoryBeforeRun } from "../../src/run/compact-before-run.js";
import { threadMemoryOf } from "../../src/run/thread.js";

vi.mock("../../src/memory/plan.js", () => ({ memoryPlanOf: vi.fn(), keptHistoryOf: vi.fn() }));
vi.mock("../../src/run/compaction.js", () => ({ compactDue: vi.fn() }));
vi.mock("../../src/run/thread.js", async (original) => ({
  ...(await original<typeof import("../../src/run/thread.js")>()),
  threadMemoryOf: vi.fn(),
}));

const record = (costUsd: number, caller = "memory"): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

beforeEach(() => {
  vi.resetAllMocks();
});

describe("#1303: budgetLeftTokens reflects token budgets", () => {
  const deps = { config: { name: "c" }, memories: { name: "k" } } as never;
  const given = (budgetTokensLeft: number) => ({
    tenantId: "tenant-1",
    threadId: "thread-1",
    rootExecutionId: "run-1",
    isNewThread: false,
    budgetUsd: Number.POSITIVE_INFINITY,
    budgetTokensLeft,
    callbacks: [],
    record: vi.fn(),
    inFrame: vi.fn(),
    sensitive: [],
  });

  it.each([
    [1500, 1500],
    [0, 0],
    [Number.POSITIVE_INFINITY, undefined],
  ])("%s tokens left of the token budgets reach the compactions as %s", async (left, expected) => {
    vi.mocked(memoryPlanOf).mockReturnValue({ compactions: [{ name: "c1" }] } as never);
    vi.mocked(threadMemoryOf).mockResolvedValue({ history: [], memory: {} });
    vi.mocked(compactDue).mockResolvedValue({ usage: [], compacted: [], skipped: [] });

    await memoryBeforeRun(deps, given(left));

    expect(compactDue).toHaveBeenCalledWith(
      deps,
      expect.anything(),
      expect.objectContaining({ budgetLeftTokens: expected }),
    );
  });
});

describe("#1366: memory before a new execution", () => {
  const runOf = (isNewThread: boolean): Record<string, unknown> => ({
    tenantId: "tenant-1",
    threadId: "thread-1",
    rootExecutionId: "run-1",
    isNewThread,
    budgetUsd: 2,
    budgetTokensLeft: Number.POSITIVE_INFINITY,
    callbacks: [],
    record: vi.fn(),
    inFrame: vi.fn(),
  });
  const run = (isNewThread: boolean) => runOf(isNewThread) as never;
  const deps = { config: { name: "c" }, memories: { name: "k" } } as never;

  it("a new thread has nothing to read and nothing to compact", async () => {
    const out = await memoryBeforeRun(deps, run(true));

    expect(out).toEqual({ history: [], memory: {}, usage: [], compacted: [] });
    expect(memoryPlanOf).not.toHaveBeenCalled();
    expect(threadMemoryOf).not.toHaveBeenCalled();
  });

  it("a thread whose plan compacts nothing is only read", async () => {
    vi.mocked(memoryPlanOf).mockReturnValue({ compactions: [] } as never);
    vi.mocked(threadMemoryOf).mockResolvedValue({ history: ["h"], memory: { a: 1 } } as never);

    const out = await memoryBeforeRun(deps, run(false));

    expect(out).toEqual({ history: ["h"], memory: { a: 1 }, usage: [], compacted: [] });
    expect(memoryPlanOf).toHaveBeenCalledWith({ name: "c" }, { name: "k" });
    expect(threadMemoryOf).toHaveBeenCalledWith(deps, {
      tenantId: "tenant-1",
      threadId: "thread-1",
    });
    expect(compactDue).not.toHaveBeenCalled();
  });

  it("the compactions due run first, with the run's budget and record, and what they spent is the run's", async () => {
    const plan = { compactions: [{ name: "c1" }] };
    vi.mocked(memoryPlanOf).mockReturnValue(plan as never);
    vi.mocked(threadMemoryOf).mockResolvedValue({ history: ["h"], memory: {} } as never);
    vi.mocked(compactDue).mockResolvedValue({
      usage: [record(0.5)],
      compacted: [{ memory: "c1" }],
      skipped: [],
    } as never);
    const given = runOf(false);

    const out = await memoryBeforeRun(deps, given as never);

    expect(compactDue).toHaveBeenCalledWith(deps, plan, {
      ...given,
      budgetLeftUsd: usd(2),
      budgetLeftTokens: undefined,
      tokens: {},
    });
    expect(out).toEqual({
      history: ["h"],
      memory: {},
      usage: [record(0.5)],
      compacted: [{ memory: "c1" }],
    });
  });
});

describe("#1661: the window of an active thread, pruned before a new execution", () => {
  const run = {
    tenantId: "tenant-1",
    threadId: "thread-1",
    rootExecutionId: "run-1",
    isNewThread: false,
    budgetUsd: 2,
    budgetTokensLeft: Number.POSITIVE_INFINITY,
    callbacks: [],
    record: vi.fn(),
    inFrame: vi.fn(),
  } as never;

  it("prunes to the kept turns, past the compactions' summaries and what a task pins; a workflow that keeps all prunes nothing", async () => {
    const pruneThreadTurns = vi.fn(() => Promise.resolve({ removed: 0, unsummarised: 0 }));
    const limits = [{ maxTurns: 7 }];
    const isRunPinned = vi.fn(() => Promise.resolve(true));
    const deps = {
      config: { name: "c" },
      memories: { name: "k" },
      turns: { pruneThreadTurns },
      isRunPinned,
    } as never;
    vi.mocked(memoryPlanOf).mockReturnValue({
      compactions: [
        { name: "c1", summaryQueueLength: 3 },
        { name: "c2", summaryQueueLength: 1 },
      ],
    } as never);
    vi.mocked(threadMemoryOf).mockResolvedValue({ history: [], memory: {} });
    vi.mocked(compactDue).mockResolvedValue({ usage: [], compacted: [], skipped: ["c2"] });
    vi.mocked(keptHistoryOf).mockReturnValue(limits);

    await memoryBeforeRun(deps, run);

    expect(pruneThreadTurns).toHaveBeenCalledWith(
      "tenant-1",
      "thread-1",
      limits,
      [
        { memory: "c1", summaries: 3 },
        { memory: "c2", summaries: 1, isSkipped: true },
      ],
      isRunPinned,
    );
    expect(keptHistoryOf).toHaveBeenCalledWith({ name: "k" });
    vi.mocked(keptHistoryOf).mockReturnValue(undefined);
    pruneThreadTurns.mockClear();

    await memoryBeforeRun(deps, run);

    expect(pruneThreadTurns).not.toHaveBeenCalled();
  });

  it("reads the thread all the same when turns went unsummarised and there is no log to tell", async () => {
    const deps = {
      config: { name: "chat-workflow" },
      memories: {},
      turns: { pruneThreadTurns: () => Promise.resolve({ removed: 3, unsummarised: 2 }) },
    } as never;
    vi.mocked(memoryPlanOf).mockReturnValue({ compactions: [] } as never);
    vi.mocked(threadMemoryOf).mockResolvedValue({ history: [], memory: {} });
    vi.mocked(keptHistoryOf).mockReturnValue([{ maxTurns: 1 }]);

    await expect(memoryBeforeRun(deps, run)).resolves.toMatchObject({ history: [] });
  });

  it.each([
    [0, 0],
    [2, 1],
  ])(
    "tells the log of %s turns removed before they were summarised, once",
    async (unsummarised, times) => {
      const warn = vi.fn();
      const deps = {
        config: { name: "chat-workflow" },
        memories: {},
        turns: { pruneThreadTurns: () => Promise.resolve({ removed: 3, unsummarised }) },
        log: { warn },
      } as never;
      vi.mocked(memoryPlanOf).mockReturnValue({ compactions: [] } as never);
      vi.mocked(threadMemoryOf).mockResolvedValue({ history: [], memory: {} });
      vi.mocked(keptHistoryOf).mockReturnValue([{ maxTurns: 1 }]);

      await memoryBeforeRun(deps, run);

      expect(warn).toHaveBeenCalledTimes(times);
      if (times === 1)
        expect(warn).toHaveBeenCalledWith(
          "memory.unsummarised-turns-removed",
          expect.stringContaining("chat-workflow: 2 turns of a thread were removed"),
          { executionId: "run-1", tenantId: "tenant-1" },
        );
    },
  );
});
