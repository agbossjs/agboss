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
 * Whether as many claimed children of `depth` wait for their own children as the instance has slots: one more is left to other instances,
 * or an instance whose children run elsewhere claims every such parent in the queue, each with a lease to renew. The bound is by depth, so
 * a deeper child can always start here and none waits for ever.
 */
export function isDepthFull(
  capacity: StepCapacity | undefined,
  claimed: ReadonlyMap<string, { readonly depth: number }>,
  depth: number,
): boolean {
  if (capacity === undefined) return false;
  const waiting = [...claimed].filter(
    ([key, child]) => child.depth === depth && remoteChildSignals.isParentWaiting(key),
  );
  return waiting.length >= capacity.maxConcurrentSteps;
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
