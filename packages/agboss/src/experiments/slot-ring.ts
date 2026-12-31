import { createHash } from "node:crypto";
import { BPS_PER_SLOT, CONTROL, FULL_BPS, MAX_VARIANTS, SLOT_COUNT } from "./types.js";

/**
 * The ring of an experiment (#1665, ADR-0048): `SLOT_COUNT` slots, each `"control"` or a variant, one slot = `BPS_PER_SLOT`
 * basis points. A subject lands on one slot for ever (a hash of the salt and its key), so the share a variant has is the
 * share of slots it owns. A reweight moves slots only between a variant and control — a variant that grows takes control's
 * slots, one that shrinks gives its own back — so no subject of an untouched variant ever changes variant.
 */

/** A refusal of a set of weights: its code and what to change. */
export interface WeightsProblem {
  readonly code: "experiment.invalid-weights" | "experiment.too-many-variants";
  readonly message: string;
}

/** The weights (basis points by variant id) as the ring can hold them: whole slots, `0..10 000` each, `10 000` at most together, at most `MAX_VARIANTS` variants. */
export function problemsOfWeights(weights: Readonly<Record<string, number>>): WeightsProblem[] {
  const entries = Object.entries(weights);
  const problems: WeightsProblem[] = [];
  if (entries.length > MAX_VARIANTS)
    problems.push({
      code: "experiment.too-many-variants",
      message: `an experiment has at most ${String(MAX_VARIANTS)} variants, got ${String(entries.length)}`,
    });
  for (const [variantId, bps] of entries)
    if (!Number.isInteger(bps) || bps < 0 || bps > FULL_BPS || bps % BPS_PER_SLOT !== 0)
      problems.push({
        code: "experiment.invalid-weights",
        message: `the weight of "${variantId}" is ${String(bps)}: a whole number of basis points from 0 to ${String(FULL_BPS)}, in steps of ${String(BPS_PER_SLOT)}`,
      });
  const total = entries.reduce((sum, [, bps]) => sum + bps, 0);
  // a weight refused by itself is the one refusal: the sum is only said of weights that are each fine
  if (problems.length === 0 && total > FULL_BPS)
    problems.push({
      code: "experiment.invalid-weights",
      message: `the weights add up to ${String(total)} basis points, at most ${String(FULL_BPS)} are shared`,
    });
  return problems;
}

/** A number of 32 bits from the hash of `parts`: the one source of this module's choices, so the same salt makes the same ring. */
const wordOf = (...parts: readonly string[]): number =>
  createHash("sha256").update(parts.join("\u0000")).digest().readUInt32BE(0);

const KNOWN_ORDERS = 64;
const orders = new Map<string, readonly number[]>();

/** The order the slots are claimed in, kept for the experiments of the process: a salt names one for ever. */
function permutationOf(salt: string): readonly number[] {
  const known = orders.get(salt);
  if (known !== undefined) return known;
  const order = shuffledSlots(salt);
  if (orders.size >= KNOWN_ORDERS) orders.clear();
  orders.set(salt, order);
  return order;
}

/** A permutation of `0..SLOT_COUNT - 1` seeded by `salt` (Fisher–Yates over hashes, from the last slot to the first). */
function shuffledSlots(salt: string): readonly number[] {
  const slots = Array.from({ length: SLOT_COUNT }, (_, slot) => slot);
  // of a fixed length: a place outside the ring is never written
  const order = Uint16Array.from(slots);
  for (const at of slots.toReversed()) {
    const other = wordOf(salt, "permutation", String(at)) % (at + 1);
    const here = order[at] ?? at;
    order[at] = order[other] ?? other;
    order[other] = here;
  }
  return [...order];
}

/** The slots `weights` ask for, as whole slots. */
const slotsOfBps = (bps: number): number => bps / BPS_PER_SLOT;

/** The weights a ring gives, by variant: the share of slots each owns, in basis points; control is no entry. */
export function weightsOfRing(ring: readonly string[]): Record<string, number> {
  const weights: Record<string, number> = {};
  for (const owner of ring)
    if (owner !== CONTROL) weights[owner] = (weights[owner] ?? 0) + BPS_PER_SLOT;
  return weights;
}

/** A new ring: each variant of `weights` takes the next slots of the salt's order, the rest is control's. */
export function allocated(
  salt: string,
  weights: Readonly<Record<string, number>>,
): readonly string[] {
  return reweighted(
    Array.from({ length: SLOT_COUNT }, () => CONTROL),
    salt,
    weights,
  );
}

/**
 * `ring` with the variants of `changes` at their new weight: the ones that shrink (or go to `0`) give back the slots they
 * claimed last, then the ones that grow (or are new) claim control's slots in the salt's order. A variant not named keeps
 * every slot. A variant that wants more than control has left is a `RangeError`: the caller checks the weights first.
 */
export function reweighted(
  ring: readonly string[],
  salt: string,
  changes: Readonly<Record<string, number>>,
): readonly string[] {
  const order = permutationOf(salt);
  const next = [...ring];
  const owned = (variantId: string): readonly number[] =>
    order.filter((slot) => next[slot] === variantId);
  const wanted = Object.entries(changes).map(([variantId, bps]) => ({
    variantId,
    delta: slotsOfBps(bps) - owned(variantId).length,
  }));
  for (const { variantId, delta } of wanted)
    if (delta < 0) for (const slot of owned(variantId).slice(delta)) next[slot] = CONTROL;
  for (const { variantId, delta } of wanted) {
    if (delta <= 0) continue;
    const free = order.filter((slot) => next[slot] === CONTROL).slice(0, delta);
    if (free.length < delta)
      throw new RangeError(
        `"${variantId}" wants ${String(delta)} more slots, control has ${String(free.length)}`,
      );
    for (const slot of free) next[slot] = variantId;
  }
  return next;
}

/** The slot a subject of an experiment lands on, for ever. */
export const slotOfSubject = (salt: string, subjectKey: string): number =>
  wordOf(salt, "subject", subjectKey) % SLOT_COUNT;

/** Who owns the slot of a subject: `"control"` or a variant id. */
export const variantOfSubject = (
  ring: readonly string[],
  salt: string,
  subjectKey: string,
): string => ring[slotOfSubject(salt, subjectKey)] ?? CONTROL;

/** A point of `0..FULL_BPS - 1` a subject maps to for one variant, independent of every other variant: the mirror of a shadow is chosen by it. */
export const unitOfSubject = (salt: string, variantId: string, subjectKey: string): number =>
  wordOf(salt, "mirror", variantId, subjectKey) % FULL_BPS;
