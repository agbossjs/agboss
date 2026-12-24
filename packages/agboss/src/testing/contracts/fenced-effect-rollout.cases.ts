import { expect } from "vitest";
import { EffectErasedError } from "../../core/erasure-errors.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import {
  IdempotencyRunStatus,
  type EffectKey,
} from "../../infrastructure/fenced-effect.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import {
  businessKeyOf,
  leaseOf,
  rejectionOf,
  writing,
  type FencedEffectTarget,
  type WriteCount,
} from "./fenced-effect-data.js";
import {
  digestsAt,
  eraseDefaultTenant,
  ROLLOUT_NEIGHBOURS,
  RolloutStep,
} from "./secret-rollout-data.js";

/**
 * The fenced-effect contract while an `idempotencySecret` is replaced instance by instance (#1628): whichever of two
 * neighbouring steps comes first, and at the same moment too, one business key is one effect. A store must exclude the
 * writers of both digests of a key: a unique index holds the writers of one digest only.
 */

type Case = ContractCase<FencedEffectTarget>;

const { Prepared, Rotated } = RolloutStep;

/** The key of `lease`'s step under the business key `order`, as an instance at `step` makes it. */
const keyAt = (step: RolloutStep, lease: ExecutionLease, order?: string): EffectKey => {
  const { current, previous } = digestsAt(step, order);
  return effectKeyForTesting(businessKeyOf(lease), {
    businessKey: current,
    ...(previous === undefined ? {} : { previousBusinessKey: previous }),
  });
};

const inTurn = (one: RolloutStep, other: RolloutStep): Case => ({
  name: `#1628: one effect in a secret's rollout: ${one}, then ${other}`,
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const [a, b] = [await leaseOf(first, "execution-1"), await leaseOf(second, "execution-2")];

    await first.effects.runOnce(keyAt(one, a), writing(first.rows, "r1", count));
    const again = await second.effects.runOnce(keyAt(other, b), writing(second.rows, "r2", count));

    expect(again).toMatchObject({
      status: IdempotencyRunStatus.Replayed,
      result: { receipt: "r1" },
    });
    expect(count.runs).toBe(1);
    expect(await first.rows.committed()).toEqual(["r1"]);
  },
});

const atOnce = (one: RolloutStep, other: RolloutStep): Case => ({
  name: `#1628: one effect in a secret's rollout, at the same moment: ${one}, and ${other}`,
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const [a, b] = [await leaseOf(first, "execution-1"), await leaseOf(second, "execution-2")];

    const outcomes = await Promise.all([
      first.effects.runOnce(keyAt(one, a), writing(first.rows, "r1", count)),
      second.effects.runOnce(keyAt(other, b), writing(second.rows, "r2", count)),
    ]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      IdempotencyRunStatus.Ran,
      IdempotencyRunStatus.Replayed,
    ]);
    expect(await first.rows.committed()).toHaveLength(1);
  },
});

const erasedBefore = (): Case => ({
  name: "#1628, #1471: an effect erased under the previous secret's digest is refused with EffectErasedError, never run again",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const [a, b] = [await leaseOf(first, "execution-1"), await leaseOf(second, "execution-2")];
    await first.effects.runOnce(keyAt(Prepared, a), writing(first.rows, "r1", count));
    await eraseDefaultTenant(first.effects);

    for (const key of [keyAt(Prepared, a), keyAt(Rotated, b)]) {
      const replay = second.effects.runOnce(key, writing(second.rows, "r2", count));
      expect(await rejectionOf(replay)).toBeInstanceOf(EffectErasedError);
    }
    expect(count.runs).toBe(1);
  },
});

/** The cases of an effect in a secret's rollout. */
export const effectRolloutCases = (): ContractGroup<FencedEffectTarget> => ({
  title: "business keys while the idempotency secret is replaced",
  cases: [
    ...ROLLOUT_NEIGHBOURS.flatMap(([one, other]) => [inTurn(one, other), atOnce(one, other)]),
    erasedBefore(),
  ],
});
