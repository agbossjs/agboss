import { expect } from "vitest";
import { Reliance, UndoMark } from "../../infrastructure/effect-undo.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { hours, seconds } from "../../units/index.js";
import type { ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import {
  asExecution,
  BY,
  BY_ANOTHER,
  MARKED,
  markOf,
  named,
  relianceOf,
  roundOf,
  type MakeCase,
  type UndoMarkKit,
} from "./effect-undo-data.js";
import { relianceCases } from "./effect-reliance.cases.js";
import { visitCases } from "./effect-visits.cases.js";
import {
  businessKeyOf,
  leaseOf,
  rejectionOf,
  type LeaseHoldingStores,
} from "./fenced-effect-data.js";

/**
 * The undo of an effect under a business key and the executions that rely on it (#1621), the same for both effect stores: the
 * result is given to another execution only with a note that it relies on it, and an undo begins only with a mark, refused while
 * somebody does. Of the two at the same moment one sees the other — the row locked, or one statement that compares and sets.
 */

const { Relied, Undone } = Reliance;

const firstOneOnly: MakeCase = (kit) => ({
  name: named(
    kit,
    "the undo that asked first is told again that it may run, after a crash too; another step's is told whose it is",
  ),
  run: async ({ clock, first, second }) => {
    const old = businessKeyOf(await leaseOf(first, "execution-1", seconds(30)));
    await kit.record(first, old, null);
    expect(await markOf(kit, first, old)).toEqual(MARKED);
    await clock.advance(seconds(31));
    const taken = businessKeyOf(await leaseOf(second, "execution-1"));

    expect(await markOf(kit, second, taken, { by: BY_ANOTHER })).toEqual({
      mark: UndoMark.AlreadyBegun,
      begunBy: BY,
    });
    expect(await markOf(kit, second, taken)).toEqual(MARKED);
  },
});

const leftToAPerson: MakeCase = (kit) => ({
  name: named(
    kit,
    "an undo left to a person marks the effect as well: no new execution is given it, and another step's undo does not run",
  ),
  run: async ({ first, second }) => {
    const own = businessKeyOf(await leaseOf(first, "execution-1"));
    const other = businessKeyOf(await leaseOf(second, "execution-2"));
    await kit.record(first, own, null);

    // nobody can say who made it: no maker is named
    expect(await kit.storeOf(first).markUndoBegun(own, { by: BY, isHeld: true })).toEqual(MARKED);

    expect(await relianceOf(kit, second, other)).toBe(Undone);
    expect(await markOf(kit, first, own, { by: BY_ANOTHER })).toEqual({
      mark: UndoMark.AlreadyBegun,
      begunBy: BY,
    });
  },
});

const nothingWritten: MakeCase = (kit) => ({
  name: named(
    kit,
    "an effect another execution made, and one with no record, are not marked: the answer says which, nothing is written",
  ),
  run: async ({ first, second }) => {
    const own = businessKeyOf(await leaseOf(first, "execution-1"));
    const other = businessKeyOf(await leaseOf(second, "execution-2"));
    await kit.record(first, own, null);

    expect(await markOf(kit, second, other, { maker: "somebody-else" })).toEqual({
      mark: UndoMark.OtherOwner,
    });
    expect(await relianceOf(kit, second, other)).toBe(Relied);
    expect(await markOf(kit, first, roundOf(own, 1))).toEqual({ mark: UndoMark.Missing });
    expect(await relianceOf(kit, first, roundOf(own, 1))).toBe(Reliance.Missing);
  },
});

const expiry: MakeCase = (kit) => ({
  name: named(
    kit,
    "the expiry removes an effect, but of a marked one only what it carries: its mark stays for good",
  ),
  run: async ({ clock, first, second }) => {
    const own = businessKeyOf(await leaseOf(first, "execution-1", hours(9)));
    const other = businessKeyOf(await leaseOf(second, "execution-2", hours(9)));
    const at = new Date(clock.now().getTime() + hours(1));
    await kit.record(first, own, at);
    await kit.record(first, roundOf(own, 1), at);
    expect(await markOf(kit, first, own)).toEqual(MARKED);
    await clock.advance(hours(2));
    await kit.storeOf(second).deleteExpired(clock.now());
    await kit.storeOf(second).deleteExpired(clock.now());

    expect(await relianceOf(kit, second, other)).toBe(Undone);
    expect(await markOf(kit, first, own)).toEqual(MARKED);
    expect(await relianceOf(kit, second, roundOf(other, 1))).toBe(Reliance.Missing);
    expect(await markOf(kit, first, roundOf(own, 1))).toEqual({ mark: UndoMark.Missing });
  },
});

const stale: MakeCase = (kit) => ({
  name: named(
    kit,
    "a lease taken over writes neither the mark nor the reliance: refused, the effect as it was",
  ),
  isFencing: true,
  run: async ({ clock, first, second }) => {
    const old = businessKeyOf(await leaseOf(first, "execution-1", seconds(30)));
    await kit.record(first, old, null);
    await clock.advance(seconds(31));
    const taken = businessKeyOf(await leaseOf(second, "execution-1"));

    expect(await rejectionOf(markOf(kit, first, old))).toBeInstanceOf(ExecutionError.Fenced);
    expect(await rejectionOf(kit.storeOf(first).relyOn(old, {}))).toBeInstanceOf(
      ExecutionError.Fenced,
    );

    expect(await markOf(kit, second, taken, { by: BY_ANOTHER })).toEqual(MARKED);
  },
});

const cancelled: MakeCase = (kit) => ({
  name: named(kit, "a cancel of the tree refuses neither: an undo runs after it"),
  run: async ({ first }) => {
    const lease = await leaseOf(first, "execution-1");
    await kit.record(first, businessKeyOf(lease), null);
    await first.leases.requestCancel(lease);

    expect(await relianceOf(kit, first, asExecution(lease, "execution-1-child"))).toBe(Relied);
    expect(await markOf(kit, first, businessKeyOf(lease), { isWholeRoot: true })).toEqual(MARKED);
  },
});

const stoppedIn =
  (mode: InterruptMode): MakeCase =>
  (kit) => ({
    name: named(
      kit,
      `a stop of the tree (${mode}) refuses neither: a refund never breaks off between two effects`,
    ),
    run: async ({ first }) => {
      const lease = await leaseOf(first, "execution-1");
      await kit.record(first, businessKeyOf(lease), null);
      await first.leases.requestStop(lease, mode);

      expect(await relianceOf(kit, first, asExecution(lease, "execution-1-child"))).toBe(Relied);
      expect(await markOf(kit, first, businessKeyOf(lease), { isWholeRoot: true })).toEqual(MARKED);
    },
  });

const stepKey: MakeCase = (kit) => ({
  name: named(
    kit,
    "a key with no business key is refused by both: nobody else is given its effect",
  ),
  run: async ({ first }) => {
    const key = effectKeyForTesting(businessKeyOf(await leaseOf(first, "execution-1")), {
      businessKey: undefined,
    });

    expect(await rejectionOf(markOf(kit, first, key))).toBeInstanceOf(Error);
    expect(await rejectionOf(kit.storeOf(first).relyOn(key, {}))).toBeInstanceOf(Error);
  },
});

/** The cases, for a store of any transaction. */
export const undoMarkCases = <TStores extends LeaseHoldingStores>(
  kit: UndoMarkKit<TStores>,
): ContractGroup<TStores> => ({
  title: "undone, or relied on",
  cases: [
    ...relianceCases(kit),
    ...visitCases(kit),
    ...[
      firstOneOnly,
      leftToAPerson,
      nothingWritten,
      expiry,
      stale,
      cancelled,
      ...Object.values(InterruptMode).map(stoppedIn),
      stepKey,
    ].map((make) => make(kit)),
  ],
});
