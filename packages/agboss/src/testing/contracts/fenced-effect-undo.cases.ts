import { expect } from "vitest";
import { IdempotencyError } from "../../core/error-families/effect-errors.js";
import { Reliance, UndoMark, undoerOf } from "../../infrastructure/effect-undo.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import { undoMarkCases } from "./effect-undo.cases.js";
import {
  businessKeyOf,
  leaseOf,
  rejectionOf,
  writing,
  type FencedEffectTarget,
  type WriteCount,
} from "./fenced-effect-data.js";

/** The undo of a `runOnce` effect and who relies on it (#1621): the shared cases, and what a later write under the key gets. */

const notRunAgain: ContractCase<FencedEffectTarget> = {
  name: "#1621: a write under the key of a marked effect is refused, its own execution's too: the work does not run",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const key = businessKeyOf(await leaseOf(first, "execution-1"));
    await first.effects.runOnce(key, writing(first.rows, "r1", count));
    const by = undoerOf("execution-1:charge-action:1");
    expect(await first.effects.markUndoBegun(key, { maker: "execution-1", by })).toEqual({
      mark: UndoMark.Marked,
    });
    const other = businessKeyOf(await leaseOf(second, "execution-2"));

    for (const [stores, again] of [[first, key] as const, [second, other] as const])
      expect(
        await rejectionOf(stores.effects.runOnce(again, writing(stores.rows, "r2", count))),
      ).toBeInstanceOf(IdempotencyError.EffectUndone);

    expect(count.runs).toBe(1);
    expect(await second.rows.committed()).toEqual(["r1"]);
  },
};

const givenAsStored: ContractCase<FencedEffectTarget> = {
  name: "#1621: an execution that relies on an effect is given its result and the step that wrote it",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const key = businessKeyOf(await leaseOf(first, "execution-1"));
    await first.effects.runOnce(key, writing(first.rows, "r1", count));

    const given = await second.effects.relyOn(
      businessKeyOf(await leaseOf(second, "execution-2")),
      {},
    );

    expect(given).toMatchObject({
      reliance: Reliance.Relied,
      record: {
        result: { receipt: "r1" },
        replayedFrom: { executionId: "execution-1", nodeId: "charge-action", visitNumber: 1 },
      },
    });
  },
};

/** The undo cases of the fenced-effect contract (#1621). */
export const effectUndoCases = (): ContractGroup<FencedEffectTarget> => {
  const { title, cases } = undoMarkCases<FencedEffectTarget>({
    title: "a write",
    storeOf: (stores) => stores.effects,
    record: async (stores, key, expiresAt) => {
      await stores.effects.runOnce(
        effectKeyForTesting(key, { expiresAt }),
        writing(stores.rows, "r", { runs: 0 }),
      );
    },
    makerOf: () => "execution-1",
  });
  return { title, cases: [...cases, notRunAgain, givenAsStored] };
};
