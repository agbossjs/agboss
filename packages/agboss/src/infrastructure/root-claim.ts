import { ExecutionRecordStatus } from "./execution-record-status.js";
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
 * build (`targetBuildId`, #1665) is claimed only by that build (`selfBuildId`), whatever its rank — the pin chose it — but only
 * when its pair is compatible. Omitted: no filter.
 */
export interface RootClaimEligibility {
  /** The claiming build's id: what a `targetBuildId` pin is matched against. */
  readonly selfBuildId?: string | undefined;
  /**
   * A canary worker (#1665, `canary: true`): claims only the roots pinned to its own build (`selfBuildId`), never an unpinned
   * root — those are the primary build's. With no `selfBuildId` it claims nothing.
   */
  readonly pinnedOnly?: boolean | undefined;
  /**
   * The profiles this instance cannot build (#1665: no key for the candidate's provider): a root or a shadow whose `targetProfile`
   * is one of them is left for another worker, and nothing behind it waits. Omitted or empty: no filter.
   */
  readonly withoutProfiles?: readonly string[] | undefined;
  /** The claiming build's rank now. */
  readonly buildSequence: number;
  readonly entries: readonly RootClaimEntry[];
}

/** The key a root's start is claimed by: `"${workflow}:${start}"`. */
export const rootEntryKeyOf = (workflow: string, start: string): string => `${workflow}:${start}`;

/** Whether the root's pin lets the claimer take it: a pin is its own build's alone, and a canary claim takes nothing unpinned. */
const isPinAllowed = (
  root: QueuedRootExecution,
  eligibility: RootClaimEligibility | undefined,
): boolean =>
  root.targetBuildId === undefined
    ? eligibility?.pinnedOnly !== true
    : root.targetBuildId === eligibility?.selfBuildId;

/** Whether the claimer proved it can start the root: its pair is one of `entries`; a root that names no snapshot can be started. */
const isStartable = (root: QueuedRootExecution, entries: readonly RootClaimEntry[]): boolean => {
  if (root.snapshotHash === undefined) return true;
  const key = rootEntryKeyOf(root.workflow, root.start);
  return entries.some(
    (entry) => entry.snapshotHash === root.snapshotHash && entry.entryKey === key,
  );
};

/**
 * Whether a build with `eligibility` may claim the root: a pin is its own build's, a profile it cannot build is another's, an
 * unstamped row is as before, a stamped one is within the entries and — unless it is pinned — the rank.
 */
export const mayClaimRoot = (
  root: QueuedRootExecution,
  eligibility: RootClaimEligibility | undefined,
): boolean => {
  if (!isPinAllowed(root, eligibility)) return false;
  if (eligibility === undefined) return true;
  const { targetProfile, snapshotHash, targetBuildId } = root;
  if (targetProfile !== undefined && eligibility.withoutProfiles?.includes(targetProfile) === true)
    return false;
  const rank = root.buildSequence ?? Number.POSITIVE_INFINITY;
  const isInRank = snapshotHash === undefined || rank <= eligibility.buildSequence;
  return (targetBuildId !== undefined || isInRank) && isStartable(root, eligibility.entries);
};

/** Whether a queued root is pinned to the claiming build and that build cannot start it (#1665): nobody ever would. */
export const isUnstartablePin = (
  root: QueuedRootExecution,
  eligibility: RootClaimEligibility,
  queuedBefore: Date,
): boolean =>
  root.targetBuildId !== undefined &&
  root.targetBuildId === eligibility.selfBuildId &&
  root.queuedAt.getTime() < queuedBefore.getTime() &&
  !isStartable(root, eligibility.entries);

/**
 * What a claiming worker reads of a queued payload (#1689): the compression codecs it knows, and the instant before which a
 * row is claimed whatever its codec, so that it ends failed (`queue.codec-unknown`) and is not waited for for ever. A row whose
 * `payloadCodec` is none of `known` and that was queued at or after `giveUpBefore` is skipped — and so is every later row of its
 * thread, which waits behind it: the claim never runs a thread's rows out of order past an unread one. Omitted: no filter.
 */
export interface RootClaimCodecs {
  /** The codec ids this worker has a decoder for. */
  readonly known: readonly string[];
  /** A row queued before this instant is claimed even when its codec is unknown. */
  readonly giveUpBefore: Date;
}

/**
 * A queued root the claiming instance found that it cannot run now (#1609): this claim skips it, and every later `Queued` root of its thread, as
 * behind an unread codec. The row itself says nothing of it: another instance's claim takes it, and so does this one's when it is named no more.
 */
export interface RefusedRoot {
  readonly tenantId: string;
  readonly executionId: string;
}

/** Whether `root` names a codec the claimer cannot read and is still within the wait: the claim skips it. */
export const isCodecBlocked = (
  root: QueuedRootExecution,
  codecs: RootClaimCodecs | undefined,
): boolean =>
  codecs !== undefined &&
  root.payloadCodec !== undefined &&
  !codecs.known.includes(root.payloadCodec) &&
  root.queuedAt.getTime() >= codecs.giveUpBefore.getTime();

/** The order a queue claims in: the longest-waiting first, ties by execution id. */
export const isQueuedBefore = (a: QueuedRootExecution, b: QueuedRootExecution): boolean =>
  a.queuedAt.getTime() < b.queuedAt.getTime() ||
  (a.queuedAt.getTime() === b.queuedAt.getTime() && a.executionId < b.executionId);

/**
 * The `Queued` rows of `rows` a claim with `codecs` skips: the unread ones, and the later rows of their threads that wait
 * behind them. The first of the two lists is the unread rows alone, oldest first.
 */
export const skippedForCodecs = (
  rows: readonly QueuedRootExecution[],
  codecs: RootClaimCodecs | undefined,
): SkippedRows => skippedRows(rows, (row) => isCodecBlocked(row, codecs));

/** What a claim skips: the `Queued` rows it may not take, oldest first, and the later rows of their threads. */
export interface SkippedRows {
  readonly unread: readonly QueuedRootExecution[];
  readonly waiting: readonly QueuedRootExecution[];
}

/** The `Queued` rows of `rows` that `isSkipped`, and those of their threads that wait behind them. */
export function skippedRows(
  rows: readonly QueuedRootExecution[],
  isSkipped: (row: QueuedRootExecution) => boolean,
): SkippedRows {
  const queued = rows.filter(
    (row) => row.status === ExecutionRecordStatus.Queued && row.erased !== true,
  );
  const unread = queued
    .filter((row) => isSkipped(row))
    .sort((a, b) => (isQueuedBefore(a, b) ? -1 : 1));
  const waiting = queued.filter(
    (row) =>
      !isSkipped(row) &&
      unread.some(
        (head) =>
          head.tenantId === row.tenantId &&
          head.threadId === row.threadId &&
          isQueuedBefore(head, row),
      ),
  );
  return { unread, waiting };
}

/**
 * What a worker claims with, from its payload codec and the clock (#1689): the codecs it reads, and the instant before which
 * a row is claimed so that it fails; `undefined` without a codec, which skips nothing.
 */
export const claimCodecsOf = (
  codec: { readonly knownIds: readonly string[]; readonly unknownWait: number } | undefined,
  clock: { now(): Date },
): RootClaimCodecs | undefined =>
  codec === undefined
    ? undefined
    : {
        known: codec.knownIds,
        giveUpBefore: new Date(clock.now().getTime() - codec.unknownWait),
      };

/** What a claim with codecs skips (#1689): how many `Queued` roots, and the oldest unread ones. */
export interface CodecBlocked {
  readonly count: number;
  readonly rows: readonly QueuedRootExecution[];
}
