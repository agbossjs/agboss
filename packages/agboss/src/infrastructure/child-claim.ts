import type { QueuedChildExecution } from "./child-execution-queue.repository.js";

/** What a claiming build may take of the child queue (#1465, ADR-0043): the types the three claims of `ChildExecutionQueueRepository` take. */

/** One point a build may continue a queued child from: the snapshot it was queued under and where it was launched (#1465). */
export interface ChildClaimEntry {
  readonly snapshotHash: string;
  /** `"${rootWorkflow}:${parentWorkflow}:${launchingNode}"`, as `QueuedChildExecution.entryKey`. */
  readonly entryKey: string;
}

/**
 * What a claiming build may take (#1465, ADR-0043): a queued child is claimed only when its `(snapshotHash, entryKey)` is
 * among `entries` — the pairs the claimer proved compatible, in TypeScript, against the snapshots of the build store —
 * **and** its `buildSequence` is at most the claimer's (`buildSequence`): an older build in a rolling deployment never takes
 * a child a newer one queued. The store filters in its one atomic claim; a row with no `snapshotHash` is not filtered.
 * Omitted: no filter (an instance with no build of its own).
 */
export interface ChildClaimEligibility {
  /** The claiming build's rank now. */
  readonly buildSequence: number;
  readonly entries: readonly ChildClaimEntry[];
}

/**
 * Whether a build with `eligibility` may claim the child (#1465, ADR-0043): a row with no recorded build is as before;
 * otherwise its `(snapshotHash, entryKey)` is one the claimer proved compatible and its rank is not above the claimer's.
 * A row that names a snapshot but no rank or no entry is not claimed (fail closed).
 */
export const mayClaim = (
  child: QueuedChildExecution,
  eligibility: ChildClaimEligibility | undefined,
): boolean => {
  if (eligibility === undefined || child.snapshotHash === undefined) return true;
  if ((child.buildSequence ?? Number.POSITIVE_INFINITY) > eligibility.buildSequence) return false;
  return eligibility.entries.some(
    (entry) => entry.snapshotHash === child.snapshotHash && entry.entryKey === child.entryKey,
  );
};
