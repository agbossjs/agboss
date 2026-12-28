/**
 * Targeted unit tests for `unwind-settle.ts` helpers: merging entries without reopening closed
 * ones, omitting empty `skipped`, marking skipped keys done, handling `keepMixed` errors in
 * `stoppedUnwind`, ordering mixed and open entries newest-first, returning promises from
 * `finish`, and passing all arguments through `bodiesSettled` to `cleanupsRan`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
} from "../../../src/flow/compensation.js";
import type { MixedEntry } from "../../../src/flow/runtime/compensation/mixed-steps.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import {
  bodiesSettled,
  mergedEntries,
  resultOf,
  skippedOf,
  stoppedUnwind,
  unwindFinishOf,
  type UnwindAcc,
  type UnwindSite,
} from "../../../src/flow/runtime/compensation/unwind-settle.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { UndoScope } from "../../../src/infrastructure/execution-undo.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds } from "../../../src/units/index.js";
import { closedOf, entryOf, TREE, undoOf } from "./fixtures/compensation-entries.js";

const cleanupsSpy = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock("../../../src/flow/runtime/interrupt-wait.js", () => ({
  cleanupsRan: cleanupsSpy,
}));

const USAGE = recordToolCost("release-room-action", 0.25);

function siteOf(overrides: Partial<UnwindSite> = {}): UnwindSite {
  return {
    tree: TREE,
    beginning: {
      undo: { undoId: "b".repeat(64), scope: UndoScope.Part },
      lease: undefined,
      cause: undefined,
      reason: CompensationReason.JoinFailed,
    },
    covers: () => true,
    runs: () => true,
    known: [],
    undoSiteOf: () => ({}) as never,
    parts: { timeout: seconds(15), registry: new CompensationRegistry() },
    stepEntries: undefined,
    clock: new VirtualClock(),
    timeout: seconds(15),
    isSealing: false,
    record: vi.fn(() => Promise.resolve()),
    tally: (usage) => usage,
    ...overrides,
  };
}

const mixedOf = (key: string, sequence: number): MixedEntry => ({
  ...entryOf(key, { sequence, action: `${key}-action` }),
  foreign: { own: [`own-${key}`], others: [{ name: `other-${key}`, executionId: "e-2" }] },
});

const skippedRecordOf = (entry: CompensationEntry, reason: string) => ({
  ...undoOf(entry),
  status: CompensationStatus.Failed,
  error: {
    name: "HoldUndoBlocked",
    code: "execution.hold-undo-blocked",
    lineage: ["execution.hold-undo-blocked"],
    message: `${entry.action}: ${reason}`,
  },
});

beforeEach(() => {
  cleanupsSpy.mockClear();
});

describe("unwind-settle helpers", () => {
  it("mergedEntries never lets a later open entry reopen a closed entry", () => {
    const merged = mergedEntries([closedOf(entryOf("stay-closed"))], [entryOf("stay-closed")]);

    expect(merged.map((entry) => [entry.key, entry.status])).toStrictEqual([
      ["stay-closed", CompensationEntryStatus.Closed],
    ]);
  });

  it("resultOf omits the skipped property when no entry was skipped", () => {
    const res = resultOf([], [], [], [], () => Promise.resolve());

    expect("skipped" in res).toBe(false);
    expect(res.skipped).toBeUndefined();
  });

  it("skippedOf records each key as done and returns empty when skippedRecordOf is absent", () => {
    const done = new Set<string>();
    const entry = entryOf("one");

    expect(skippedOf(siteOf({ skippedRecordOf: undefined }), [entry], done, "stop")).toStrictEqual(
      [],
    );
    expect(done.has("one")).toBe(true);

    const doneWithFormatter = new Set<string>();
    const records = skippedOf(siteOf({ skippedRecordOf }), [entry], doneWithFormatter, "stop");
    expect(doneWithFormatter.has("one")).toBe(true);
    expect(records.map((r) => r.error?.message)).toStrictEqual(["reserve-room-action: stop"]);
  });

  it("stoppedUnwind records usage and rethrows once when keepMixed fails, without retrying mixed", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const saveSpy = vi
      .spyOn(trees, "saveIfAbsentInTree")
      .mockRejectedValue(new Error("keep-mixed-fail"));
    const record = vi.fn(() => Promise.resolve());
    const site = siteOf({
      parts: { timeout: seconds(15), registry: new CompensationRegistry(), trees },
      record,
      skippedRecordOf,
    });
    const acc: UnwindAcc = {
      closed: [],
      usage: [USAGE],
      failures: [],
      mixed: [mixedOf("m1", 1)],
    };

    await expect(
      stoppedUnwind(
        site,
        acc,
        () => [],
        () => Promise.resolve(),
        new Set(),
        "stopped",
      ),
    ).rejects.toThrow("keep-mixed-fail");

    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledExactlyOnceWith([USAGE]);
  });

  it("stoppedUnwind sorts mixed and remaining open entries newest-first and returns a Promise finish", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const site = siteOf({
      parts: { timeout: seconds(15), registry: new CompensationRegistry(), trees },
      skippedRecordOf,
    });
    const acc: UnwindAcc = {
      closed: [],
      usage: [],
      failures: [],
      mixed: [mixedOf("low", 1)],
    };
    const open = [entryOf("mid", { sequence: 2 }), entryOf("high", { sequence: 3 })];

    const result = await stoppedUnwind(
      site,
      acc,
      () => open,
      () => Promise.resolve(),
      new Set(),
      "stopped",
    );

    expect(result.skipped?.map((r) => r.compensated.idempotencyKey)).toStrictEqual([
      "high",
      "mid",
      "low",
    ]);
    const finishReturn = result.finish();
    expect(finishReturn).toBeInstanceOf(Promise);
    await finishReturn;
  });

  it("unwindFinishOf returns a Promise no-op when not over", async () => {
    const end = vi.fn(() => Promise.resolve());
    const finish = unwindFinishOf(false, end);
    const returned = finish();

    expect(returned).toBeInstanceOf(Promise);
    await returned;
    expect(end).not.toHaveBeenCalled();
  });

  it("bodiesSettled forwards every site field to cleanupsRan", async () => {
    const clock = new VirtualClock();
    const lost = new AbortController().signal;
    const cleanupBound = { startedAt: 100 };
    const matches = () => true;
    const site = siteOf({
      clock,
      lost,
      cleanupBound,
      runs: matches,
      parts: {
        timeout: seconds(15),
        interruptTimeout: seconds(4),
        registry: new CompensationRegistry(),
      },
      stepEntries: undefined,
    });

    await bodiesSettled(site);

    expect(cleanupsSpy).toHaveBeenCalledExactlyOnceWith({
      tree: TREE,
      stepEntries: undefined,
      timeout: seconds(4),
      clock,
      bound: cleanupBound,
      lost,
      matches,
    });
  });
});
