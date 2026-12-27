/**
 * #1872 (money-runtime shard): unit tests for `lost-spend-store.ts` and `src/run/lost-spend.ts` —
 * keeping, reading, passing and draining spend of stopped passes and unfinished steps.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { LedgerState } from "../../src/finops/ledger-mark.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { executionScopeOf } from "../../src/flow/runtime/carried-scope.js";
import { carrySpend, unrecordedSpendOf } from "../../src/flow/runtime/carried-spend.js";
import {
  LOST_SPEND_CONFIG,
  LOST_SPEND_KEY,
  keepLostSpend,
  lostBeforeOf,
  lostSpendConfig,
  lostSpendOf,
  readLostSpend,
  takeLostSpend,
} from "../../src/flow/runtime/lost-spend-store.js";
import {
  endedPass,
  keptInTree,
  leaveLostSpend,
  type EndingPass,
} from "../../src/run/lost-spend.js";
import { VirtualClock } from "../../src/testing/index.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE = { tenantId: "t-1", rootExecutionId: "root-1" };
const NOW = new Date("2026-10-20T12:00:00.000Z");

const usage = (
  costUsd: number,
  caller = "agent:a",
  extra: Partial<UsageRecord> = {},
): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
  ...extra,
});

const memoryTrees = () => {
  const rows = new Map<string, string>();
  return {
    rows,
    saveIfAbsentInTree: vi.fn((_tree: unknown, key: string, value: string) => {
      if (rows.has(key)) return Promise.resolve(false);
      rows.set(key, value);
      return Promise.resolve(true);
    }),
    findByIdInTree: vi.fn((_tree: unknown, key: string) => Promise.resolve(rows.get(key))),
  };
};

describe("#1872: lost-spend-store", () => {
  it("keeps nothing when usage is empty; otherwise writes under the first free pass number and identifies unmarked records", async () => {
    const trees = memoryTrees();
    await keepLostSpend(trees, TREE, { executionId: "e-1", usage: [] }, NOW);
    expect(trees.saveIfAbsentInTree).not.toHaveBeenCalled();

    const written = usage(1, "written", {
      ledger: { state: LedgerState.Written, ledgerId: "l:0", madeAt: NOW },
    });
    const keyed = usage(2, "keyed", { ledgerKey: { id: "k:0", madeAt: NOW } });
    const plain = usage(3, "plain");

    await keepLostSpend(trees, TREE, { executionId: "e-1", usage: [written, keyed, plain] }, NOW);
    await keepLostSpend(trees, TREE, { executionId: "e-2", usage: [usage(4, "other")] }, NOW);

    expect([...trees.rows.keys()]).toEqual([`${LOST_SPEND_KEY}0`, `${LOST_SPEND_KEY}1`]);
    const all = await lostSpendOf(trees, TREE);
    expect(all.map((r) => r.caller)).toEqual(["written", "keyed", "plain", "other"]);
    expect(all[0]?.ledger).toEqual({ state: LedgerState.Written, ledgerId: "l:0", madeAt: NOW });
    expect(all[0]?.ledgerKey).toBeUndefined();
    expect(all[1]?.ledgerKey).toEqual({ id: "k:0", madeAt: NOW });
    expect(all[2]?.ledgerKey).toEqual({ id: "lost:root-1:0:2", madeAt: NOW });

    const onlyE2 = await lostSpendOf(trees, TREE, "e-2");
    expect(onlyE2.map((r) => r.caller)).toEqual(["other"]);
  });

  it("readLostSpend returns empty without tree keys, and logs and returns empty when reading fails", async () => {
    const warn = vi.fn();
    expect(await readLostSpend({ log: { warn } }, TREE)).toEqual([]);
    expect(await readLostSpend({ compensation: {}, log: { warn } }, TREE)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    const failing = {
      findByIdInTree: vi.fn().mockRejectedValue(new Error("store down")),
    };
    const outRoot = await readLostSpend({ compensation: { trees: failing }, log: { warn } }, TREE);
    expect(outRoot).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "cost.lost-spend-unread",
      expect.stringContaining("execution root-1"),
      { executionId: "root-1", tenantId: "t-1" },
    );

    warn.mockClear();
    const outChild = await readLostSpend(
      { compensation: { trees: failing }, log: { warn } },
      TREE,
      "child-9",
    );
    expect(outChild).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "cost.lost-spend-unread",
      expect.stringContaining("execution child-9"),
      { executionId: "child-9", tenantId: "t-1" },
    );

    // Works without a logger too
    expect(await readLostSpend({ compensation: { trees: failing } }, TREE)).toEqual([]);
  });

  it("lostSpendConfig and takeLostSpend pass a copy once; lostBeforeOf subtracts held records", async () => {
    expect(LOST_SPEND_CONFIG).toBe("agbossLostSpend");
    expect(lostSpendConfig([])).toStrictEqual({});
    const one = usage(1, "one");
    const cfg = lostSpendConfig([one]);
    expect(cfg).toStrictEqual({ [LOST_SPEND_CONFIG]: [one] });
    expect(cfg[LOST_SPEND_CONFIG] as UsageRecord[]).not.toBe(undefined);
    expect(takeLostSpend({ configurable: cfg })).toEqual([one]);
    expect(takeLostSpend({ configurable: cfg })).toEqual([]);
    expect(takeLostSpend(undefined)).toEqual([]);
    expect(takeLostSpend({})).toEqual([]);

    const trees = memoryTrees();
    const held = usage(1, "held", { ledgerKey: { id: "k:held", madeAt: NOW } });
    const missing = usage(2, "missing", { ledgerKey: { id: "k:miss", madeAt: NOW } });
    await keepLostSpend(trees, TREE, { executionId: "e-1", usage: [held, missing] }, NOW);
    expect(await lostBeforeOf({ compensation: { trees } }, TREE, "e-1", [held])).toEqual([missing]);
  });
});

describe("#1872: src/run/lost-spend", () => {
  const makeMeter = (made: readonly UsageRecord[] = []) => {
    const settled = vi.fn(() => Promise.resolve());
    const record = vi.fn(() => Promise.resolve());
    const notIn = vi.fn((held: readonly UsageRecord[]) => {
      const set = new Set(held);
      return made.filter((r) => !set.has(r));
    });
    return {
      settled,
      record,
      notIn,
      meter: asFixture<EndingPass["meter"]>({
        settled,
        record,
        made: { notIn },
      }),
    };
  };

  it("keptInTree skips when trees missing or usage empty, writes with clock time, and warns when failing", async () => {
    const written = vi.fn(() => Promise.resolve());
    const trees = memoryTrees();
    await keptInTree({} as never, { runId: "r-1", tenantId: "t-1" }, [usage(1)], written);
    await keptInTree(
      { compensation: { trees } } as never,
      { runId: "r-1", tenantId: "t-1" },
      [],
      written,
    );
    expect(written).not.toHaveBeenCalled();

    const clock = new VirtualClock(NOW);
    const u = usage(2, "u");
    await keptInTree(
      { compensation: { trees }, clock } as never,
      { runId: "r-1", tenantId: "t-1" },
      [u],
      written,
    );
    expect(written).toHaveBeenCalledTimes(1);
    const stored = await lostSpendOf(trees, { tenantId: "t-1", rootExecutionId: "r-1" });
    expect(stored[0]?.ledgerKey?.madeAt).toEqual(NOW);

    // Without deps.clock it falls back to systemClock
    const trees2 = memoryTrees();
    await keptInTree(
      { compensation: { trees: trees2 } } as never,
      { runId: "r-2", tenantId: "t-1" },
      [u],
      written,
    );
    const stored2 = await lostSpendOf(trees2, { tenantId: "t-1", rootExecutionId: "r-2" });
    expect(stored2[0]?.ledgerKey?.madeAt).toBeInstanceOf(Date);

    // Failure logs cost.lost-spend-unkept without throwing
    const warn = vi.fn();
    const failWrite = vi.fn(() => Promise.reject(new Error("ledger down")));
    await keptInTree(
      { compensation: { trees }, log: { warn } } as never,
      { runId: "r-1", tenantId: "t-1" },
      [u],
      failWrite,
    );
    expect(warn).toHaveBeenCalledWith(
      "cost.lost-spend-unkept",
      expect.stringContaining("execution r-1"),
      { executionId: "r-1", tenantId: "t-1" },
    );

    // Works without a logger when keeping fails
    await expect(
      keptInTree(
        { compensation: { trees } } as never,
        { runId: "r-1", tenantId: "t-1" },
        [u],
        failWrite,
      ),
    ).resolves.toBeUndefined();
  });

  it("leaveLostSpend marks unmarked risen spend as RecordedElsewhere, skips empty or taken-over passes, and settles before keeping", async () => {
    const trees = memoryTrees();
    const unmarked = usage(1, "unmarked");
    const marked = usage(2, "marked", {
      ledger: { state: LedgerState.Written, ledgerId: "l:m", madeAt: NOW },
    });
    const thrown = new Error("thrown");
    carrySpend(thrown, [unmarked, marked], executionScopeOf("r-1"));
    const order: string[] = [];
    const { meter, settled } = makeMeter([usage(3, "in-meter")]);
    settled.mockImplementation(() => {
      order.push("settled");
      return Promise.resolve();
    });
    trees.saveIfAbsentInTree.mockImplementationOnce((_t, k, v) => {
      order.push("save");
      trees.rows.set(k, v);
      return Promise.resolve(true);
    });

    await leaveLostSpend({ compensation: { trees }, clock: new VirtualClock(NOW) } as never, {
      runId: "r-1",
      tenantId: "t-1",
      meter,
      spent: [],
      waiting: [usage(4, "waiting")],
      thrown,
      cause: new Error("paused"),
    });
    expect(order).toEqual(["settled", "save"]);
    const saved = await lostSpendOf(trees, { tenantId: "t-1", rootExecutionId: "r-1" });
    expect(saved.map((r) => [r.caller, r.ledger?.state])).toEqual([
      ["waiting", undefined],
      ["in-meter", undefined],
      ["unmarked", LedgerState.RecordedElsewhere],
      ["marked", LedgerState.Written],
    ]);

    // Empty lost does nothing
    const empty = makeMeter([]);
    await leaveLostSpend({ compensation: { trees } } as never, {
      runId: "r-2",
      tenantId: "t-1",
      meter: empty.meter,
      spent: [],
      thrown: new Error("x"),
      cause: new Error("y"),
    });
    expect(empty.settled).not.toHaveBeenCalled();

    // Lease lost or Fenced does not write to tree keys
    for (const cause of [
      new ExecutionLeaseLostError({ rootExecutionId: "r-3" }),
      new ExecutionError.Fenced({ scopeKey: "s", token: 1, reason: "fenced" } as never),
    ]) {
      const m = makeMeter([usage(1, "lost")]);
      await leaveLostSpend({ compensation: { trees } } as never, {
        runId: "r-3",
        tenantId: "t-1",
        meter: m.meter,
        spent: [],
        thrown: cause,
        cause,
      });
      expect(m.settled).not.toHaveBeenCalled();
    }
  });

  it("endedPass records lost spend and carries spend when thrown !== cause; logs unreadable unfinished spend", async () => {
    const warn = vi.fn();
    const { meter, record } = makeMeter([usage(1, "lost")]);
    const thrown = new Error("thrown");
    const cause = new Error("cause");
    const carried = usage(2, "carried");
    carrySpend(thrown, [carried], executionScopeOf("r-1"));
    const held = usage(5, "held");
    const lostBefore = usage(6, "lost-before");
    const write = vi.fn((ended: unknown) => Promise.resolve(ended));

    const ended = await endedPass(
      {
        log: { warn },
        graph: {
          checkpointer: {},
          getState: vi.fn().mockRejectedValue(new Error("cp down")),
        },
      } as never,
      {
        runId: "r-1",
        tenantId: "t-1",
        meter,
        spent: [],
        held: [held],
        lostBefore: [lostBefore],
        thrown,
        cause,
      },
      write,
      false,
    );

    expect(ended).toBe(cause);
    expect(record).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "cost.lost-spend-unread",
      expect.stringContaining("execution r-1"),
      { executionId: "r-1", tenantId: "t-1" },
    );
    expect(unrecordedSpendOf(cause, executionScopeOf("r-1")).map((r) => r.caller)).toEqual([
      "lost-before",
      "carried",
      "lost",
    ]);

    // Same thrown === cause does not drain and reorder its own carried spend before newly lost spend
    const same = new Error("same");
    const sameCarried = usage(9, "same-carried");
    const sameLost = usage(10, "same-lost");
    carrySpend(same, [sameCarried], executionScopeOf("r-2"));
    const m2 = makeMeter([sameLost]);
    await endedPass(
      { graph: { checkpointer: undefined } } as never,
      {
        runId: "r-2",
        tenantId: "t-1",
        meter: m2.meter,
        spent: [],
        thrown: same,
        cause: same,
      },
      write,
      false,
    );
    expect(m2.notIn).toHaveBeenCalledWith([]);
    expect(unrecordedSpendOf(same, executionScopeOf("r-2")).map((r) => r.caller)).toEqual([
      "same-lost",
      "same-carried",
    ]);
  });
});
