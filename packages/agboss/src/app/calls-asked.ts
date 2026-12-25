import { createHash } from "node:crypto";
import type { UnknownEffectsAt } from "../flow/runtime/compensation/unknown-effects.js";
import type { ExecutionTreeValue } from "../infrastructure/execution-tree.repository.js";

/**
 * How often the framework asked again, by itself, what became of a call its tree is held for (#1843): kept with the tree's
 * keys before the tree is lifted for it, so that a crash, a takeover or a second instance never starts the count again.
 */

/** How often a call is asked about over the whole of its hold; then a person settles it. */
export const MAX_ASKS = 3;

/** The hold a call has been waiting in since: the first one, though each ask lifts it and holds the tree anew. */
export interface HeldSince {
  readonly heldAt: number;
  readonly holdEpoch: number;
}

/** One ask: when, of which hold, and since when that one was waiting. */
export interface CallAsk {
  readonly askedAt: number;
  /** The epoch of the hold it lifted: the next one is this ask's own. */
  readonly liftedEpoch: number;
  readonly since: HeldSince;
}

/** The asks of a call made until now. */
export interface CallAsks {
  readonly times: number;
  readonly last?: CallAsk | undefined;
}

const askKeyOf = (callId: string, time: number): string =>
  `@agboss/call-asked/${createHash("sha256").update(callId).digest("hex")}/${String(time)}`;

/** Written only after the framework itself cleared `holdEpoch`, so an operator's lift never silences the next hold. */
const askLiftedKeyOf = (holdEpoch: number): string =>
  `@agboss/call-asked-lifted/${String(holdEpoch)}`;

const finiteNumberIn = (value: ExecutionTreeValue, field: string): number | undefined => {
  const found = (value as Readonly<Record<string, ExecutionTreeValue>> | null)?.[field];
  return typeof found === "number" && Number.isFinite(found) ? found : undefined;
};

const numberIn = (value: ExecutionTreeValue, field: string): number =>
  finiteNumberIn(value, field) ?? 0;

const askIn = (value: ExecutionTreeValue): CallAsk => ({
  askedAt: numberIn(value, "askedAt"),
  liftedEpoch: numberIn(value, "liftedEpoch"),
  since: { heldAt: numberIn(value, "heldAt"), holdEpoch: numberIn(value, "holdEpoch") },
});

/** How often `callId` was asked about, and the last ask. */
export async function asksOf({ trees, tree }: UnknownEffectsAt, callId: string): Promise<CallAsks> {
  let last: CallAsk | undefined;
  for (let time = 1; time <= MAX_ASKS; time += 1) {
    const value = await trees.findByIdInTree(tree, askKeyOf(callId, time));
    if (value === undefined) return { times: time - 1, last };
    last = askIn(value);
  }
  return { times: MAX_ASKS, last };
}

/** Counts one more ask of `callId`, which had `times` until now; `false`: another instance counted it first. */
export const keptAsk = (
  { trees, tree }: UnknownEffectsAt,
  callId: string,
  times: number,
  { askedAt, liftedEpoch, since }: CallAsk,
): Promise<boolean> =>
  trees.saveIfAbsentInTree(tree, askKeyOf(callId, times + 1), {
    ...{ askedAt, liftedEpoch },
    ...{ heldAt: since.heldAt, holdEpoch: since.holdEpoch },
  });

/** Marks that the framework itself finished lifting `holdEpoch` for an ask, keeping `since` for the next hold. */
export const markAskLifted = (
  { trees, tree }: UnknownEffectsAt,
  holdEpoch: number,
  since: HeldSince,
): Promise<boolean> =>
  trees.saveIfAbsentInTree(tree, askLiftedKeyOf(holdEpoch), {
    heldAt: since.heldAt,
    holdEpoch: since.holdEpoch,
  });

/** The hold the framework kept when it lifted `holdEpoch` for an ask; `undefined` if a person lifted it or a crash cut it short. */
export async function askLiftedOf(
  { trees, tree }: UnknownEffectsAt,
  holdEpoch: number,
): Promise<HeldSince | undefined> {
  const value = await trees.findByIdInTree(tree, askLiftedKeyOf(holdEpoch));
  if (value === undefined) return undefined;
  const heldAt = finiteNumberIn(value, "heldAt");
  const epoch = finiteNumberIn(value, "holdEpoch");
  return heldAt === undefined || epoch === undefined ? undefined : { heldAt, holdEpoch: epoch };
}
