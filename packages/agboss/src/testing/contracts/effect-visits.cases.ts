import { expect } from "vitest";
import {
  Reliance,
  RELIANTS_MAX,
  UndoMark,
  type VisitOfStep,
} from "../../infrastructure/effect-undo.js";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import type { ContractCase } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import {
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

/** One execution, several visits of its steps that were given one effect (#1621): a part of it is not undone under one that stands. */

const { Relied, Undone } = Reliance;
const OWN = { isOwnExecution: true } as const;

const visit = (visitNumber: number): VisitOfStep => ({ nodeId: "again-action", visitNumber });
/** `key` as another visit of its execution asks with it. */
const asVisit = (key: EffectKey, visitNumber: number): EffectKey =>
  effectKeyForTesting(key, { origin: { executionId: "execution-1", ...visit(visitNumber) } });

const ofPart: MakeCase = (kit) => ({
  name: named(
    kit,
    "another visit of the maker's own execution keeps the undo of a part from running, not one it falls with, nor the end of the execution or its tree",
  ),
  run: async ({ first, second }) => {
    const maker = businessKeyOf(await leaseOf(first, "execution-1"));
    const asked = [
      {},
      { fallenVisits: [visit(1)] },
      { fallenVisits: [visit(1), visit(2)] },
      { isWholeExecution: true },
      { isWholeRoot: true },
    ] as const;
    const standing = [[visit(1), visit(2)], [visit(2)], [], [], []];
    for (const [round, request] of asked.entries()) {
      const own = roundOf(maker, round);
      await kit.record(first, own, null);
      for (const [stores, visitNumber] of [
        [second, 1],
        [first, 2],
        [first, 1],
      ] as const)
        expect(await relianceOf(kit, stores, asVisit(own, visitNumber), OWN)).toBe(Relied);

      const visits = standing[round] ?? [];
      expect(await markOf(kit, second, own, request)).toEqual(
        visits.length === 0
          ? MARKED
          : { mark: UndoMark.ReliedOn, reliedBy: { executions: [], visits } },
      );
    }
  },
});

const besideExecution: MakeCase = (kit) => ({
  name: named(
    kit,
    "a visit and another execution that were given the effect are kept apart: the end of the maker's execution still does not undo it under the other one",
  ),
  run: async ({ first, second }) => {
    const own = businessKeyOf(await leaseOf(first, "execution-1"));
    const other = businessKeyOf(await leaseOf(second, "execution-2"));
    await kit.record(first, own, null);
    expect(await relianceOf(kit, first, asVisit(own, 1), OWN)).toBe(Relied);
    expect(await relianceOf(kit, second, other)).toBe(Relied);

    expect(await markOf(kit, first, own, { isWholeExecution: true })).toEqual({
      mark: UndoMark.ReliedOn,
      reliedBy: { executions: [{ executionId: "execution-2", rootExecutionId: "execution-2" }] },
    });
    // a person decides: the other execution keeps it, no visit of the maker's is given it again
    expect(await relianceOf(kit, second, other)).toBe(Relied);
    for (const visitNumber of [1, 2])
      expect(await relianceOf(kit, first, asVisit(own, visitNumber), OWN)).toBe(Undone);
  },
});

const fullList: MakeCase = (kit) => ({
  name: named(
    kit,
    `a record names ${String(RELIANTS_MAX)} visits and counts the rest: a counted one keeps the undo of a part from running, whoever falls with it`,
  ),
  run: async ({ first, second }) => {
    const maker = businessKeyOf(await leaseOf(first, "execution-1"));
    const fallenVisits = Array.from({ length: RELIANTS_MAX + 1 }, (_, index) => visit(index + 1));
    for (const round of [0, 1]) {
      const own = roundOf(maker, round);
      await kit.record(first, own, null);
      for (const { visitNumber } of fallenVisits)
        expect(await relianceOf(kit, second, asVisit(own, visitNumber), OWN)).toBe(Relied);

      expect(
        await markOf(kit, first, own, round === 0 ? { fallenVisits } : { isWholeExecution: true }),
      ).toEqual(
        round === 0
          ? { mark: UndoMark.ReliedOn, reliedBy: { executions: [], unlistedVisits: 1 } }
          : MARKED,
      );
    }
  },
});

const atTheSameMoment: MakeCase = (kit) => ({
  name: named(
    kit,
    "the undo of a part and another visit's reliance at the same moment, round after round: exactly one of them wins",
  ),
  run: async ({ first, second }) => {
    const maker = businessKeyOf(await leaseOf(first, "execution-1"));
    for (let round = 0; round < ROUNDS; round += 1) {
      const own = roundOf(maker, round);
      await kit.record(first, own, null);

      const [marked, relied] = await inTurn<UndoMark | Reliance>(
        round,
        async () => (await markOf(kit, first, own)).mark,
        () => relianceOf(kit, second, asVisit(own, 1), OWN),
      );

      expect([
        [UndoMark.Marked, Undone],
        [UndoMark.ReliedOn, Relied],
      ]).toContainEqual([marked, relied]);
    }
  },
});

/** The cases of the visits of the execution that made an effect. */
export const visitCases = <TStores extends LeaseHoldingStores>(
  kit: UndoMarkKit<TStores>,
): readonly ContractCase<TStores>[] =>
  [ofPart, besideExecution, fullList, atTheSameMoment].map((make) => make(kit));
