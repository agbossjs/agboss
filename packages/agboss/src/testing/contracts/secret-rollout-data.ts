import {
  ErasureKind,
  isErasable,
  type ErasureTarget,
} from "../../infrastructure/execution-erasure.js";

/**
 * Two instances in the rollout of a new `idempotencySecret` (#1628): each makes the digest of a business key under its
 * current secret and under the previous one, so in the rollout's middle the two hold one pair the other way round.
 */

/** Which secret an instance writes under, and which other one it knows. */
export enum RolloutStep {
  Before = "the old secret alone",
  Prepared = "the old secret, the new one as previous",
  Rotated = "the new secret, the old one as previous",
  After = "the new secret alone",
}

const { Before, Prepared, Rotated, After } = RolloutStep;

/** Every two steps that run side by side in the rollout, in both orders. */
export const ROLLOUT_NEIGHBOURS: readonly (readonly [RolloutStep, RolloutStep])[] = [
  [Before, Prepared],
  [Prepared, Before],
  [Prepared, Rotated],
  [Rotated, Prepared],
  [Rotated, After],
  [After, Rotated],
];

/** The digests an instance holds of one business key. */
export interface RolloutDigests {
  readonly current: string;
  readonly previous?: string;
}

/** The digests an instance at `step` holds of the business key `order`. */
export function digestsAt(step: RolloutStep, order = "order:42"): RolloutDigests {
  const [old, next] = [`old ${order}`, `new ${order}`];
  switch (step) {
    case Before:
      return { current: old };
    case Prepared:
      return { current: old, previous: next };
    case Rotated:
      return { current: next, previous: old };
    case After:
      return { current: next };
  }
}

/** Erases everything of the tenant `default` through the store's own `eraseData` (#1471). */
export async function eraseDefaultTenant(store: object): Promise<void> {
  if (!isErasable(store)) throw new Error("the store has no eraseData");
  const target: ErasureTarget = {
    scope: { kind: ErasureKind.Tenant, tenantId: "default" },
    keys: () => Promise.resolve({ roots: [], threads: [] }),
  };
  await store.eraseData(target);
}
