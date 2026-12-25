import { expect } from "vitest";
import { Reliance, RELIANTS_MAX, UndoMark } from "../../infrastructure/effect-undo.js";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import type { ContractCase } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import {
  asExecution,
  MARKED,
  markOf,
  named,
  relianceOf,
  roundOf,
  type MakeCase,
  type UndoMarkKit,
} from "./effect-undo-data.js";
import { businessKeyOf, leaseOf, type LeaseHoldingStores } from "./fenced-effect-data.js";
import { inTurn, ROUNDS } from "./outbound-call-race.cases.js";

/** An undo and another execution that is given the effect (#1621): of the two at the same moment one sees the other. */

const { Relied, Undone } = Reliance;

const atTheSameMoment: MakeCase = (kit) => ({
  name: named(
    kit,
    "the undo's mark and another execution's reliance at the same moment, round after round: exactly one of them wins",
  ),
  run: async ({ first, second }) => {
    const maker = businessKeyOf(await leaseOf(first, "execution-1"));
    const reliant = businessKeyOf(await leaseOf(second, "execution-2"));
    for (let round = 0; round < ROUNDS; round += 1) {
      const [own, other] = [roundOf(maker, round), roundOf(reliant, round)];
      await kit.record(first, own, null);

      const [marked, relied] = await inTurn<UndoMark | Reliance>(
        round,
        async () => (await markOf(kit, first, own)).mark,
        () => relianceOf(kit, second, other),
      );

      expect([
        [UndoMark.Marked, Undone],
        [UndoMark.ReliedOn, Relied],
      ]).toContainEqual([marked, relied]);
    }
  },
});

/** Two instances in the middle of a rotation of the idempotency secret: each has the other's digest as the previous one. */
const rotated: MakeCase = (kit) => ({
  name: named(
    kit,
    "while the idempotency secret is rotated both digests of a key are one effect: the mark and the reliance still see each other",
  ),
  run: async ({ first, second }) => {
    const maker = businessKeyOf(await leaseOf(first, "execution-1"));
    const reliant = businessKeyOf(await leaseOf(second, "execution-2"));
    const digests = (key: EffectKey, round: number, isNew: boolean): EffectKey => {
      const [old, fresh] = [`old:${String(round)}`, `new:${String(round)}`];
      return effectKeyForTesting(key, {
        businessKey: isNew ? fresh : old,
        previousBusinessKey: isNew ? old : fresh,
      });
    };
    for (let round = 0; round < ROUNDS; round += 1) {
      await kit.record(first, digests(maker, round, false), null);
      const isNew = round % 4 < 2;

      const [marked, relied] = await inTurn<UndoMark | Reliance>(
        round,
        async () => (await markOf(kit, first, digests(maker, round, isNew))).mark,
        () => relianceOf(kit, second, digests(reliant, round, !isNew)),
      );

      expect([
        [UndoMark.Marked, Undone],
        [UndoMark.ReliedOn, Relied],
      ]).toContainEqual([marked, relied]);
    }
  },
});

const sameTree: MakeCase = (kit) => ({
  name: named(
    kit,
    "a reliant of the same tree keeps the undo of a part from running, not the undo of the whole tree",
  ),
  run: async ({ first, second }) => {
    const lease = await leaseOf(first, "execution-1");
    const child = asExecution(lease, "execution-1-child");
    for (const isWholeRoot of [false, true]) {
      const round = isWholeRoot ? 1 : 0;
      const own = roundOf(businessKeyOf(lease), round);
      await kit.record(first, own, null);
      expect(await relianceOf(kit, second, roundOf(child, round))).toBe(Relied);

      const answer = await markOf(kit, first, own, isWholeRoot ? { isWholeRoot } : {});

      expect(answer).toEqual(
        isWholeRoot
          ? MARKED
          : {
              mark: UndoMark.ReliedOn,
              reliedBy: {
                executions: [{ executionId: "execution-1-child", rootExecutionId: "execution-1" }],
              },
            },
      );
    }
  },
});

const anotherTree: MakeCase = (kit) => ({
  name: named(
    kit,
    "a reliant of another tree is found beside one of the same tree, whichever came first: the whole tree's undo does not run",
  ),
  run: async ({ first, second }) => {
    const lease = await leaseOf(first, "execution-1");
    const child = asExecution(lease, "execution-1-child");
    const other = businessKeyOf(await leaseOf(second, "execution-2"));
    for (const round of [0, 1]) {
      const own = roundOf(businessKeyOf(lease), round);
      await kit.record(first, own, null);
      const keys = [roundOf(child, round), roundOf(other, round)];
      for (const key of round === 0 ? keys : keys.toReversed())
        expect(await relianceOf(kit, second, key)).toBe(Relied);

      expect(await markOf(kit, first, own, { isWholeRoot: true })).toEqual({
        mark: UndoMark.ReliedOn,
        reliedBy: {
          executions: [{ executionId: "execution-2", rootExecutionId: "execution-2" }],
        },
      });
    }
  },
});

const fullList: MakeCase = (kit) => ({
  name: named(
    kit,
    `a record names ${String(RELIANTS_MAX)} executions, each once, and counts the rest: one it only counted keeps the whole tree's undo from running too`,
  ),
  run: async ({ first, second }) => {
    const lease = await leaseOf(first, "execution-1");
    const own = businessKeyOf(lease);
    await kit.record(first, own, null);
    for (let child = 0; child < RELIANTS_MAX; child += 1)
      for (const stores of [first, second])
        expect(await relianceOf(kit, stores, asExecution(lease, `child-${String(child)}`))).toBe(
          Relied,
        );
    const other = businessKeyOf(await leaseOf(second, "execution-2"));
    expect(await relianceOf(kit, second, other)).toBe(Relied);

    expect(await markOf(kit, first, own, { isWholeRoot: true })).toEqual({
      mark: UndoMark.ReliedOn,
      reliedBy: { executions: [], unlistedReliances: 1 },
    });
  },
});

const afterRefusal: MakeCase = (kit) => ({
  name: named(
    kit,
    "after a refused undo the named execution is given the effect again, a new one is not; after one that began nobody is",
  ),
  run: async ({ first, second }) => {
    const own = businessKeyOf(await leaseOf(first, "execution-1"));
    const listed = businessKeyOf(await leaseOf(second, "execution-2"));
    const late = businessKeyOf(await leaseOf(second, "execution-3"));
    await kit.record(first, own, null);
    expect(await relianceOf(kit, second, listed)).toBe(Relied);
    expect(await markOf(kit, first, own)).toMatchObject({ mark: UndoMark.ReliedOn });

    expect(await relianceOf(kit, second, listed)).toBe(Relied);
    expect(await relianceOf(kit, second, late)).toBe(Undone);

    const begun = roundOf(own, 1);
    await kit.record(first, begun, null);
    expect(await markOf(kit, first, begun)).toEqual(MARKED);
    expect(await relianceOf(kit, second, roundOf(listed, 1))).toBe(Undone);
  },
});

/** The cases of who relies on an effect. */
export const relianceCases = <TStores extends LeaseHoldingStores>(
  kit: UndoMarkKit<TStores>,
): readonly ContractCase<TStores>[] =>
  [atTheSameMoment, rotated, sameTree, anotherTree, fullList, afterRefusal].map((make) =>
    make(kit),
  );
