import type { QueuedRootExecution } from "./root-execution-queue.repository.js";

/** What a claiming build may take of the root queue (#1614, #1465 R11): the types the claim of `RootExecutionQueueRepository` takes. */

/** One point a build may continue a queued root from: the snapshot it was queued under and its start, `"${workflow}:${start}"`. */
export interface RootClaimEntry {
  readonly snapshotHash: string;
  /** `"${workflow}:${start}"`, as the row names its start. */
  readonly entryKey: string;
}

/**
 * What a claiming build may take (#1465 R11): a queued root is claimed only when its `(snapshotHash, entryKey)` is among
 * `entries` — the pairs the claimer proved compatible — and its `buildSequence` is at most the claimer's: an older build in a
 * rolling deployment never starts a root a newer one queued. A row with no `snapshotHash` is not filtered; a row pinned to a
 * build (`targetBuildId`, #1665) is claimed only by that build (`selfBuildId`). Omitted: no filter.
 */
export interface RootClaimEligibility {
  /** The claiming build's id: what a `targetBuildId` pin is matched against. */
  readonly selfBuildId?: string | undefined;
  /** The claiming build's rank now. */
  readonly buildSequence: number;
  readonly entries: readonly RootClaimEntry[];
}

/** The key a root's start is claimed by: `"${workflow}:${start}"`. */
export const rootEntryKeyOf = (workflow: string, start: string): string => `${workflow}:${start}`;

/** Whether a build with `eligibility` may claim the root: a pin is its own build's, an unstamped row is as before, a stamped one is within rank and entries. */
export const mayClaimRoot = (
  root: QueuedRootExecution,
  eligibility: RootClaimEligibility | undefined,
): boolean => {
  if (root.targetBuildId !== undefined && root.targetBuildId !== eligibility?.selfBuildId)
    return false;
  if (eligibility === undefined || root.snapshotHash === undefined) return true;
  if ((root.buildSequence ?? Number.POSITIVE_INFINITY) > eligibility.buildSequence) return false;
  const key = rootEntryKeyOf(root.workflow, root.start);
  return eligibility.entries.some(
    (entry) => entry.snapshotHash === root.snapshotHash && entry.entryKey === key,
  );
};
