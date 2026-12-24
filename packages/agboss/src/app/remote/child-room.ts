import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { claimRoomOf, type StepCapacity } from "../step-slots.js";

/** The claimed children at work on this instance, by tree key. */
type ClaimedChildren = ReadonlyMap<
  string,
  { readonly tenantId: string; readonly executionId: string }
>;

/**
 * The children a worker may claim now: each claimed child counted once, by its slot or its claim (#767), and one that only waits for its
 * own children not at all, or a chain of children longer than the instance's slots would wait for ever.
 */
export function childRoomOf(capacity: StepCapacity | undefined, claimed: ClaimedChildren): number {
  const working = [...claimed].filter(([key]) => !remoteChildSignals.isParentWaiting(key));
  return claimRoomOf(
    capacity,
    working.map(([, child]) => child),
  );
}

/**
 * Whether the instance has claimed as many children of the depth of `key`, one that waits for its own children included, as it has slots:
 * one more is left to other instances, or an instance whose children run elsewhere claims every such parent in the queue, each with a lease
 * to renew. The bound is by depth and a claim takes the deepest child first, so one instance alone never stands still.
 */
export function isDepthFull(
  capacity: StepCapacity | undefined,
  claimed: ReadonlyMap<string, { readonly depth: number }>,
  key: string,
  depth: number,
): boolean {
  if (capacity === undefined) return false;
  const others = [...claimed].filter(([other, child]) => other !== key && child.depth === depth);
  return others.length >= capacity.maxConcurrentSteps;
}

/** Calls `look` when a claimed child begins to wait: its own child was queued before that, and a look then found no room. */
export function whenRoomIsLeft(
  capacity: StepCapacity | undefined,
  claimed: ClaimedChildren,
  look: () => void,
): () => void {
  if (capacity === undefined) return () => undefined;
  return remoteChildSignals.onParentWaits((key, isWaiting) => {
    if (isWaiting && claimed.has(key)) look();
  });
}
