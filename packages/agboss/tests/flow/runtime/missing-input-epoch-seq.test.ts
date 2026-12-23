/**
 * #1571 (Q1), the lift told by the status history's own order: two instances' clocks never say whether an operator's lift came
 * after an ask closed. The ask keeps the thread's newest lift when it opens (`@agboss/ask-lift-seq/<stepKey>` in the tree's
 * keys); a lift is after it when its `seq` is above that one and above the newest hold's.
 */
import { describe, expect, it } from "vitest";
import { HOLD_POLICY_ACTOR } from "../../../src/application/hold-policy.js";
import {
  askKeyFor,
  noteAskOpened,
  type AskIdentity,
} from "../../../src/flow/runtime/missing-input-epoch.js";
import { PauseStatus, type PauseRecord } from "../../../src/infrastructure/pause-record.js";
import { StatusTrigger } from "../../../src/turns/status-transition.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { testFrame } from "../../helpers/frame.js";

const frame = testFrame();
const BASE = `${frame.step.idempotencyKey}:missing-input`;
const LIFT_KEY = `@agboss/ask-lift-seq/${BASE}`;
const identity: AskIdentity = { workflow: "pay-workflow", node: "pay-action", fields: ["limit"] };
const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (seconds: number): Date => new Date(T0 + seconds * 1000);

/** The ask's pause, expired at `T+2s` by the clock of the instance that expired it. */
const expired = asFixture<PauseRecord>({
  pauseId: "pause-1",
  stepKey: BASE,
  status: PauseStatus.Cancelled,
  input: { ...identity },
  resolvedAt: at(2),
});

interface Row {
  readonly seq: number;
  readonly trigger: StatusTrigger;
  readonly at: Date;
  readonly actor?: string;
}
const row = (seq: number, trigger: StatusTrigger, seconds: number, actor?: string): Row => ({
  seq,
  trigger,
  at: at(seconds),
  ...(actor === undefined ? {} : { actor }),
});

/** A tree's keys, a thread's history and the ask's pause records, as the ask's seam reads them. */
function seam(rows: Row[], keys: Record<string, number> = {}, withTrees = true) {
  const saved = new Map<string, number>(Object.entries(keys));
  const calls: unknown[][] = [];
  const parts = {
    pauses: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([expired]) },
    history: { statusHistory: () => Promise.resolve(rows) },
    ...(withTrees
      ? {
          trees: {
            saveIfAbsentInTree: (tree: unknown, key: string, value: number) => {
              calls.push(["save", tree, key, value]);
              if (saved.has(key)) return Promise.resolve(false);
              saved.set(key, value);
              return Promise.resolve(true);
            },
            findByIdInTree: (_tree: unknown, key: string) => Promise.resolve(saved.get(key)),
          },
        }
      : {}),
  };
  return { parts: asFixture<never>(parts), saved, calls };
}

const keyOf = (rows: Row[], keys?: Record<string, number>) =>
  askKeyFor(frame, seam(rows, keys).parts, identity);

describe("#1571 Q1: a lift ordered by the history's seq, not by two clocks", () => {
  it("an expiry stamped T+2s and a lift stamped T+1s (a slower clock) is still a lift after it: the next epoch", async () => {
    const rows = [
      row(1, StatusTrigger.Start, 0),
      row(2, StatusTrigger.Hold, 2),
      row(3, StatusTrigger.LiftHold, 1),
    ];

    expect(await keyOf(rows, { [LIFT_KEY]: 0 })).toBe(`${BASE}@1`);
  });

  it("a lift the ask opened after (or with) is no lift after it", async () => {
    const rows = [row(3, StatusTrigger.LiftHold, 9), row(4, StatusTrigger.Hold, 1)];

    expect(await keyOf(rows, { [LIFT_KEY]: 3 })).toBe(BASE);
  });

  it("a hold lifted while the ask waited does not advance the epoch once the ask's own expiry held the tree again", async () => {
    const rows = [row(2, StatusTrigger.LiftHold, 9), row(5, StatusTrigger.Hold, 1)];

    expect(await keyOf(rows, { [LIFT_KEY]: 0 })).toBe(BASE);
  });

  it("a lift after the newest hold counts whatever the times say, and with no hold at all", async () => {
    expect(
      await keyOf([row(5, StatusTrigger.Hold, 9), row(6, StatusTrigger.LiftHold, 0)], {
        [LIFT_KEY]: 4,
      }),
    ).toBe(`${BASE}@1`);
    expect(await keyOf([row(2, StatusTrigger.LiftHold, 0)], { [LIFT_KEY]: 1 })).toBe(`${BASE}@1`);
  });

  it("the hold policy's own lift is none, and the newest operator lift is the one that counts", async () => {
    const policy = row(7, StatusTrigger.LiftHold, 0, HOLD_POLICY_ACTOR);

    expect(await keyOf([row(2, StatusTrigger.Hold, 2), policy], { [LIFT_KEY]: 0 })).toBe(BASE);
    expect(
      await keyOf([row(9, StatusTrigger.LiftHold, 0), row(3, StatusTrigger.LiftHold, 5)], {
        [LIFT_KEY]: 5,
      }),
    ).toBe(`${BASE}@1`);
  });

  it("an ask that opened before its lift was kept is told by the times, as it was", async () => {
    const rows = [row(3, StatusTrigger.LiftHold, 1)];

    expect(await keyOf(rows)).toBe(BASE);
    expect(await keyOf([row(3, StatusTrigger.LiftHold, 5)])).toBe(`${BASE}@1`);
    expect(await askKeyFor(frame, seam(rows, {}, false).parts, identity)).toBe(BASE);
  });
});

describe("#1571 Q1: a history pruned whole", () => {
  it("began its seq again: the lift is told by the times, as the pause's close and the lift's time say", async () => {
    // the ask kept a lift at 7; the history now ends at 4 (the lift in it is at 3)
    const rows = [row(1, StatusTrigger.Start, 0), row(3, StatusTrigger.LiftHold, 5)];

    expect(await keyOf(rows, { [LIFT_KEY]: 7 })).toBe(`${BASE}@1`);
    expect(await keyOf([row(3, StatusTrigger.LiftHold, 1)], { [LIFT_KEY]: 7 })).toBe(BASE);
  });

  it("a history that reaches the kept lift is not pruned: its seq tells", async () => {
    expect(await keyOf([row(7, StatusTrigger.LiftHold, 5)], { [LIFT_KEY]: 7 })).toBe(BASE);
    expect(await keyOf([row(7, StatusTrigger.Start, 5)], { [LIFT_KEY]: 7 })).toBe(BASE);
  });
});

describe("#1571 Q1: the ask keeps the newest lift when it opens", () => {
  it("under the ask's key, once, in the tree of the root: the newest operator lift's seq, 0 for none", async () => {
    const rows = [
      row(1, StatusTrigger.LiftHold, 0),
      row(4, StatusTrigger.LiftHold, 0),
      row(6, StatusTrigger.LiftHold, 0, HOLD_POLICY_ACTOR),
      row(7, StatusTrigger.Hold, 0),
    ];
    const kept = seam(rows);
    const none = seam([row(1, StatusTrigger.Hold, 0)]);

    await noteAskOpened(frame, kept.parts, BASE);
    await noteAskOpened(frame, none.parts, BASE);

    expect(kept.saved.get(LIFT_KEY)).toBe(4);
    expect(none.saved.get(LIFT_KEY)).toBe(0);
    expect(kept.calls[0]?.[1]).toEqual({
      tenantId: frame.execution.tenant.tenantId,
      rootExecutionId: frame.execution.executionId,
    });
  });

  it("a second opening under the key keeps the first one's lift", async () => {
    const first = seam([row(2, StatusTrigger.LiftHold, 0)]);
    await noteAskOpened(frame, first.parts, BASE);
    const again = seam([row(5, StatusTrigger.LiftHold, 0)], { [LIFT_KEY]: 2 });

    await noteAskOpened(frame, again.parts, BASE);

    expect(again.saved.get(LIFT_KEY)).toBe(2);
  });

  it("keeps nothing where the seam has no tree keys or no history", async () => {
    const bare = seam([], {}, false);
    const noHistory = seam([]);
    delete (noHistory.parts as { history?: unknown }).history;

    await noteAskOpened(frame, bare.parts, BASE);
    await noteAskOpened(frame, noHistory.parts, BASE);

    expect(noHistory.calls).toEqual([]);
  });
});
