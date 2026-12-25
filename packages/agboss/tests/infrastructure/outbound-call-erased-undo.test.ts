import { describe, expect, it } from "vitest";
import { EffectErasedError } from "../../src/core/erasure-errors.js";
import { EffectUndoState, undoerOf } from "../../src/infrastructure/effect-undo.js";
import { ErasureKind, isErasable } from "../../src/infrastructure/execution-erasure.js";
import { isTreeDataProbe } from "../../src/infrastructure/tree-data-probe.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { roundOf } from "../../src/testing/contracts/effect-undo-data.js";
import {
  businessKeyOf,
  leaseOf,
  rejectionOf,
} from "../../src/testing/contracts/fenced-effect-data.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { recorded } from "../../src/testing/contracts/outbound-call-data.js";
import { hours } from "../../src/units/index.js";
import { inMemoryOutboundCalls, sqliteOutboundCalls } from "./contracts/outbound-call-stores.js";
import { inMemoryTarget, sqliteTarget } from "./contracts/store-kinds.js";

/**
 * #1621 + #1471 + #1689: outbound-call undo marks on erased trees and emptied marked calls, on both built-in stores.
 */

const BY = undoerOf("execution-1:charge-action:1");
const REQUEST = { maker: "owner-1", by: BY };
const OWNER_TARGET = {
  scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "o-1" },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
} as const;

const scopedKey = (lease: Awaited<ReturnType<typeof leaseOf>>, executionId: string) =>
  effectKeyForTesting(businessKeyOf(lease), {
    ownerId: "o-1",
    threadId: "t-1",
    rootExecutionId: executionId,
  });

const targets = [
  ["in-memory", () => inMemoryTarget(inMemoryOutboundCalls)],
  ["SQLite", () => sqliteTarget(sqliteOutboundCalls)],
] as const;

describe.each(targets)("outbound-call undo and erasure (%s)", (_name, makeTarget) => {
  it(
    "refuses markUndoBegun and relyOn on a call of an erased tree with EffectErasedError",
    withTarget(makeTarget(), async ({ first, second }) => {
      if (!isErasable(first.calls)) throw new Error("expected erasable outbound call store");
      const key = scopedKey(await leaseOf(first, "execution-1"), "execution-1");
      const other = scopedKey(await leaseOf(second, "execution-2"), "execution-2");
      await recorded(first, key);
      await first.calls.markCompleted(key, "owner-1", '{"receipt":"r1"}', null);

      await first.calls.eraseData(OWNER_TARGET);

      expect(await rejectionOf(first.calls.markUndoBegun(key, REQUEST))).toBeInstanceOf(
        EffectErasedError,
      );
      expect(await rejectionOf(second.calls.relyOn(other, {}))).toBeInstanceOf(EffectErasedError);
    }),
  );

  it(
    "keeps an emptied marked call's tree identity without counting it as data left behind",
    withTarget(makeTarget(), async ({ clock, first, second }) => {
      if (!isTreeDataProbe(second.calls) || !isErasable(second.calls))
        throw new Error("expected erasable, probing outbound call store");
      const key = scopedKey(await leaseOf(first, "execution-1", hours(9)), "execution-1");
      const kept = roundOf(
        scopedKey(await leaseOf(second, "execution-2", hours(9)), "execution-2"),
        1,
      );
      const at = new Date(clock.now().getTime() + hours(1));
      await recorded(first, key);
      await first.calls.markCompleted(key, "owner-1", '{"receipt":"r1"}', at);
      await first.calls.markUndoBegun(key, REQUEST);
      await recorded(second, kept);
      await second.calls.markCompleted(kept, "owner-1", '{"receipt":"r2"}', null);
      await second.calls.markUndoBegun(kept, { maker: "owner-1", by: undoerOf("execution-2:a:1") });
      const tree1 = { tenantId: "default", rootExecutionId: "execution-1", executionIds: [] };
      const tree2 = { tenantId: "default", rootExecutionId: "execution-2", executionIds: [] };
      expect(await second.calls.holdsDataOf(tree1)).toBe(true);

      await clock.advance(hours(2));
      await second.calls.deleteExpired(clock.now());

      const rows = await second.calls.findAllByTenantIdAndRootExecutionId("default", "execution-1");
      expect(rows).toMatchObject([
        {
          tenantId: "default",
          rootExecutionId: "execution-1",
          request: "",
          undoState: EffectUndoState.Begun,
          undoBegunBy: BY,
        },
      ]);
      expect(rows[0]).not.toHaveProperty("result");
      expect(await second.calls.holdsDataOf(tree1)).toBe(false);
      expect(await second.calls.holdsDataOf(tree2)).toBe(true);
      const erased = await second.calls.eraseData(OWNER_TARGET);
      expect(erased.tombstoned.outbound_calls).toBe(2);
      expect(await rejectionOf(first.calls.markUndoBegun(key, REQUEST))).toBeInstanceOf(
        EffectErasedError,
      );
    }),
  );
});
