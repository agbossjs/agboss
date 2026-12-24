/** #1609: what a queued root spent before its first checkpoint, told to its record as it is spent; the parts on fakes. */
import { describe, expect, it, vi } from "vitest";
import { CostCategory, CostSource, costCategoryOf, ZERO_USAGE } from "../../src/finops/usage.js";
import { ledgerMarkOf } from "../../src/finops/ledger-mark.js";
import { keptAsSpent, queuedTurnFrom } from "../../src/run/queued-turn.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { usd } from "../../src/units/index.js";

const call = (cost: number): UsageRecord => ({
  ...ZERO_USAGE,
  caller: "memory:note-memory",
  model: "test/compactor",
  provider: "test-model-provider",
  costUsd: usd(cost),
  costSource: CostSource.Api,
});

function rig(options: { readonly ledgerFails?: boolean; readonly signal?: AbortSignal } = {}) {
  const spent: UsageRecord[] = [call(0.25)];
  const order: string[] = [];
  const completeIfStatus = vi.fn((..._write: unknown[]) => {
    order.push("record");
    return Promise.resolve(true);
  });
  const warn = vi.fn();
  const ledger = vi.fn((records: readonly UsageRecord[]) => {
    order.push("ledger");
    spent.push(...records);
    return options.ledgerFails === true ? Promise.reject(new Error("down")) : Promise.resolve();
  });
  const record = keptAsSpent(
    { turns: { completeIfStatus }, log: { info: vi.fn(), warn, error: vi.fn() } },
    "turn-1",
    { executionId: "root-1", tenantId: "acme", spent, signal: options.signal },
    ledger,
  );
  return { record, completeIfStatus, warn, order };
}

const warning = (amount: string, why: string) => [
  "root-queue.spend-not-recorded",
  `root root-1 spent $${amount} before its first step and its record was not told (${why}): begun again, its cost misses what the record lacks`,
  { executionId: "root-1", tenantId: "acme" },
];

describe("#1609: a queued root's record is told what it spends before its first step", () => {
  it("each call: the ledger first, then the whole amount, earlier tries in it, while the record is running", async () => {
    const { record, completeIfStatus, warn, order } = rig();
    await record([call(0.5)]);
    await record([call(1)]);

    expect(order).toEqual(["ledger", "record", "ledger", "record"]);
    expect(completeIfStatus.mock.calls).toEqual(
      [0.75, 1.75].map((costUsd) => [
        "turn-1",
        "running",
        expect.objectContaining({ status: "running", costUsd, route: [] }) as unknown,
        { reason: "what the root spent before its first step" },
      ]),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("a call that cost nothing writes no record", async () => {
    const { record, completeIfStatus, order } = rig();
    await record([call(0)]);
    await record([]);
    expect(order).toEqual(["ledger", "ledger"]);
    expect(completeIfStatus).not.toHaveBeenCalled();
  });

  it("a record that was not told is a warning with the amount, never a failure of the run", async () => {
    const failing = rig();
    failing.completeIfStatus.mockRejectedValueOnce(new Error("no answer"));
    await failing.record([call(0.5)]);
    expect(failing.warn.mock.calls).toEqual([warning("0.75", "Error: no answer")]);

    const moved = rig();
    moved.completeIfStatus.mockResolvedValueOnce(false);
    await moved.record([call(0.5)]);
    expect(moved.warn.mock.calls).toEqual([warning("0.75", "it is not running any more")]);
  });

  it("once the lease is over the record is not written: it may be another worker's", async () => {
    const { record, completeIfStatus, warn } = rig({ signal: AbortSignal.abort() });
    await record([call(0.5)]);
    expect(completeIfStatus).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([warning("0.75", "the lease of its tree is over")]);
  });

  it("an amount the budgets' ledger did not take is not kept either: the failure goes on, with a warning when it was paid", async () => {
    const { record, completeIfStatus, warn } = rig({ ledgerFails: true });
    await expect(record([call(0)])).rejects.toThrow("down");
    expect(warn).not.toHaveBeenCalled();
    await expect(record([call(0.5)])).rejects.toThrow("down");
    expect(completeIfStatus).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      warning("0.75", "the budgets' ledger was not written: Error: down"),
    ]);
  });
});

describe("#1609: the record a try finds", () => {
  const createdAt = "2026-01-05T09:00:00.000Z";

  it("one that spent nothing has no earlier spend", () => {
    expect(queuedTurnFrom({ id: "turn-1", costUsd: usd(0), createdAt })).toEqual({
      id: "turn-1",
      earlier: [],
    });
  });

  it("what it spent is one record of the memories, in the ledger already", () => {
    const { earlier } = queuedTurnFrom({ id: "turn-1", costUsd: usd(0.5), createdAt });
    expect(earlier).toEqual([
      {
        ...ZERO_USAGE,
        caller: "memory:earlier-tries",
        model: "memory:earlier-tries",
        provider: "(none)",
        costUsd: 0.5,
        costSource: CostSource.Api,
        ledger: {
          state: "written",
          ledgerId: "turn-1:earlier-tries",
          madeAt: new Date(createdAt),
        },
      },
    ]);
    const [record] = earlier;
    expect(ledgerMarkOf(record ?? {})).toBeDefined();
    expect(costCategoryOf(record?.caller ?? "")).toBe(CostCategory.Memory);
  });
});
