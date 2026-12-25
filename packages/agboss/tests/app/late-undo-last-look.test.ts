/**
 * #1852 (M3): `unwound()` runs `afterLoop` (the durable last look) even when an earlier refund
 * failed, and undoes or names any newly found open entry instead of losing it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
} from "../../src/flow/compensation.js";
import { UndoScope } from "../../src/infrastructure/execution-undo.js";
import { systemClock } from "../../src/infrastructure/clock.js";
import { seconds } from "../../src/units/index.js";
import { closedOf, entryOf, TREE } from "../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({ undone: vi.fn() }));
vi.mock("../../src/flow/runtime/compensation/undo.js", () => ({ undone: mocks.undone }));

import { unwound } from "../../src/flow/runtime/compensation/unwind.js";

beforeEach(() => {
  mocks.undone.mockReset();
});

describe("#1852 last look after undo regardless of outcome (M3)", () => {
  it("runs afterLoop even when a refund declined and undoes the newly found entry", async () => {
    const first = entryOf("first");
    const late = entryOf("late");
    const ran: string[] = [];
    let afterCalls = 0;

    mocks.undone.mockImplementation((entry: typeof first) => {
      ran.push(entry.key);
      if (entry.key === "first") {
        const failed = closedOf(entry, CompensationStatus.Failed);
        return Promise.resolve({ entry: failed, record: failed.undo, usage: [] });
      }
      const ok = closedOf(entry, CompensationStatus.Compensated);
      return Promise.resolve({ entry: ok, record: ok.undo, usage: [] });
    });

    const result = await unwound({
      tree: TREE,
      beginning: {
        undo: { undoId: "a".repeat(64), scope: UndoScope.Tree },
        lease: undefined,
        cause: undefined,
        reason: CompensationReason.ExecutionFailed,
      },
      covers: () => true,
      runs: () => true,
      known: [first],
      undoSiteOf: () => ({}) as never,
      clock: systemClock,
      timeout: seconds(10),
      isSealing: false,
      record: () => Promise.resolve(),
      tally: (usage) => usage,
      afterLoop: () => {
        afterCalls += 1;
        return Promise.resolve([first, late]);
      },
    });

    expect(afterCalls).toBe(1);
    expect(ran).toEqual(["first", "late"]);
    expect(result.failures.length).toBe(1);
    expect(
      result.closed.some((e) => e.key === "late" && e.status === CompensationEntryStatus.Closed),
    ).toBe(true);
  });

  it("names the newly found entry instead of undoing when held-stop was set before the last look", async () => {
    const first = entryOf("first");
    const late = entryOf("late");
    const ran: string[] = [];
    let stopped = false;

    mocks.undone.mockImplementation((entry: typeof first) => {
      ran.push(entry.key);
      stopped = true;
      const ok = closedOf(entry, CompensationStatus.Compensated);
      return Promise.resolve({ entry: ok, record: ok.undo, usage: [] });
    });

    const result = await unwound({
      tree: TREE,
      beginning: {
        undo: { undoId: "a".repeat(64), scope: UndoScope.Tree },
        lease: undefined,
        cause: undefined,
        reason: CompensationReason.ExecutionFailed,
      },
      covers: () => true,
      runs: () => true,
      known: [first],
      undoSiteOf: () => ({}) as never,
      clock: systemClock,
      timeout: seconds(10),
      isSealing: false,
      record: () => Promise.resolve(),
      tally: (usage) => usage,
      stopReasonBeforeUndo: () => Promise.resolve(stopped ? "stopped while held" : undefined),
      skippedRecordOf: (entry, why) => ({
        compensated: entry.compensated,
        compensator: {
          name: entry.compensator,
          kind: "action" as never,
          promptHash: undefined,
          schemaHash: undefined,
        },
        reason: CompensationReason.ExecutionFailed,
        status: CompensationStatus.Failed,
        error: {
          code: "execution.hold-undo-blocked",
          message: why,
          name: "HoldUndoBlocked",
          lineage: [],
        },
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:00.000Z",
      }),
      afterLoop: vi.fn(() => Promise.resolve([first, late])),
    });

    expect(ran).toEqual(["first"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped?.[0]?.error?.code).toBe("execution.hold-undo-blocked");
    expect(result.skipped?.[0]?.error?.message).toBe("stopped while held");
  });
});
