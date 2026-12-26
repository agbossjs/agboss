import { usd } from "../../src/units/index.js";
/**
 * #860 D1 (recovery shard): the lost pass of a run no recovery continues, read from its tree's mark
 * before its keys go — one call of unknown cost under the run's own ledger key for a run that can
 * call a model, none for one that cannot or a tree with no mark, one for a mark of another shape
 * (fail closed) — and counted by the instance's tally under its workflow.
 */
import { describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";
import {
  lostRunLedgerIdOf,
  lostRunUsageOf,
  spentStateOf,
  tallyLostRun,
} from "../../src/app/lost-attempt.js";
import { CostSource, NO_PROVIDER, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { keepLostSpend } from "../../src/flow/runtime/lost-spend-store.js";

const spendMocks = vi.hoisted(() => ({
  checkpointStateOf: vi.fn(),
  unfinishedSpendOf: vi.fn(),
}));

vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: () => ({ workflow: { name: "quote-workflow" } }),
}));
vi.mock("../../src/app/execution-history.js", () => ({
  checkpointStateOf: spendMocks.checkpointStateOf,
}));
vi.mock("../../src/run/paused.js", () => ({
  unfinishedSpendOf: spendMocks.unfinishedSpendOf,
}));
vi.mock("../../src/run/run-budgets.js", () => ({
  readingGraphOf: () => ({}),
}));

const NINE = new Date("2026-01-05T09:00:00.000Z");
const STATE = { runId: "run-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

function partsWith(mark: unknown) {
  const findByIdInTree = vi.fn(() => Promise.resolve(mark));
  const parts = {
    deps: {} as AppDeps,
    trees: { findByIdInTree } as never,
    clock: new VirtualClock(NINE),
  };
  return { parts, findByIdInTree };
}

describe("#860 D1: a lost run's call of unknown cost", () => {
  it("a run that can call a model: one, no amount, under the run's ledger key, dated now", async () => {
    const { parts, findByIdInTree } = partsWith({ callsModel: true });

    const usage = await lostRunUsageOf(parts, STATE);

    expect(findByIdInTree).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "run-1" },
      "@agboss/without-recovery",
    );
    expect(usage).toEqual([
      expect.objectContaining({
        caller: "lost-pass:quote-workflow",
        model: "unknown",
        costUsd: usd(0),
        costSource: CostSource.Unknown,
        ledgerKey: { id: "unknown:lost-run:acme:run-1", madeAt: NINE },
      }),
    ]);
    expect(lostRunLedgerIdOf(STATE)).toBe("unknown:lost-run:acme:run-1");
  });

  it("a run that calls no model, or a tree no transport marked: none", async () => {
    expect(await lostRunUsageOf(partsWith({ callsModel: false }).parts, STATE)).toEqual([]);
    expect(await lostRunUsageOf(partsWith(undefined).parts, STATE)).toEqual([]);
  });

  it("a mark of another shape reads as a run that can: one (fail closed)", async () => {
    for (const mark of [true, null, "x", { callsModel: "no" }, {}])
      expect(await lostRunUsageOf(partsWith(mark).parts, STATE)).toHaveLength(1);
  });

  it("the tally counts them under the workflow; none counted for none, and none without a tally", async () => {
    const recorded = vi.fn();
    const deps = { observer: { unknownCosts: { recorded, unrecorded: vi.fn() } } } as never;
    const usage = await lostRunUsageOf(partsWith({ callsModel: true }).parts, STATE);

    tallyLostRun(deps, STATE, []);
    tallyLostRun(deps, STATE, usage);
    tallyLostRun({ observer: {} } as never, STATE, usage);

    expect(recorded.mock.calls).toEqual([["quote-workflow", 1]]);
  });
});

describe("#1872: spentStateOf", () => {
  const usageOf = (id: string, amount: number): UsageRecord => ({
    ...ZERO_USAGE,
    caller: `step:${id}`,
    model: "m",
    provider: NO_PROVIDER,
    costUsd: usd(amount),
    costSource: CostSource.Estimated,
    ledgerKey: { id, madeAt: NINE },
  });

  it("joins checkpoint, unfinished and lost spend; without compensation trees keeps unfinished without warning", async () => {
    const warn = vi.fn();
    spendMocks.checkpointStateOf.mockResolvedValue({ usage: [usageOf("u-cp", 1)] });
    spendMocks.unfinishedSpendOf.mockResolvedValue([usageOf("u-unf", 2)]);

    const withoutComp = await spentStateOf({ log: { warn } } as never, STATE);
    expect(withoutComp.usage.map((entry) => entry.ledgerKey?.id)).toEqual(["u-cp", "u-unf"]);
    expect(warn).not.toHaveBeenCalled();

    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await keepLostSpend(
      trees,
      { tenantId: "acme", rootExecutionId: "run-1" },
      { executionId: "run-1", usage: [usageOf("u-lost", 3)] },
      NINE,
    );
    const withComp = await spentStateOf({ compensation: { trees }, log: { warn } } as never, STATE);
    expect(withComp.usage.map((entry) => entry.ledgerKey?.id)).toEqual(["u-cp", "u-unf", "u-lost"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("logs code, message, executionId and tenantId when reading extra spend throws, keeping checkpoint usage", async () => {
    const warn = vi.fn();
    const failure = new Error("store down");
    spendMocks.checkpointStateOf.mockResolvedValue({ usage: [usageOf("u-cp", 1)] });
    spendMocks.unfinishedSpendOf.mockRejectedValue(failure);

    const result = await spentStateOf({ log: { warn } } as never, STATE);

    expect(result.usage.map((entry) => entry.ledgerKey?.id)).toEqual(["u-cp"]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "cost.lost-spend-unread",
      "what the stopped and waiting steps of execution run-1 spent could not be read, its report shows less than the ledger: Error: store down",
      { executionId: "run-1", tenantId: "acme" },
    );
  });
});
