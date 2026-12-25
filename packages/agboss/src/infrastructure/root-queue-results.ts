import { isLiveRow } from "./tenant-fairness.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";

/** What `RootExecutionQueueRepository` answers besides the root rows, and how an in-memory queue counts and matches them (#1614). */

/** What `enqueue` answers (#1614): the root queued, the same business key's earlier root, a business key with other input, an erased tree, or a root that is over. */
export type EnqueueRootOutcome =
  | { readonly kind: "enqueued"; readonly row: QueuedRootExecution }
  | { readonly kind: "replayed"; readonly row: QueuedRootExecution }
  | { readonly kind: "conflict" }
  | SlotTaken
  /** It came after its `enqueueUntil`, and no row of it is there: nothing was written. */
  | { readonly kind: "late" }
  | { readonly kind: "erased" }
  /** The root of this very id ran and is over (#1689): its lease was removed after its end, or its tree is being or was collected. Nothing was written. */
  | { readonly kind: "ended" };

/**
 * A schedule slot (#1615): another root holds this `scheduleSlotKey`, so the slot was fired. The answer names that root when it is
 * of the asking root's tenant, and never hands its row over: a schedule may have moved from one tenant to another since.
 */
export interface SlotTaken {
  readonly kind: "slot-taken";
  /** The root that has the slot; `undefined` when it is another tenant's. */
  readonly executionId: string | undefined;
}

/** Whether the save of `root` comes too late at `now`: at the very instant it already does. */
export const isLate = ({ enqueueUntil }: QueuedRootExecution, now: Date): boolean =>
  enqueueUntil !== undefined && enqueueUntil.getTime() <= now.getTime();

/** A root whose row outlives the retention: a schedule still has to learn that it was queued (#1615). */
export interface KeptRoot {
  readonly tenantId: string;
  readonly executionId: string;
}

/**
 * Whether the row of a root that is withdrawn stays, `Cancelled` and with no payload: a business key replays it, and a schedule's
 * slot stays taken (#1615) — the root was started for it, and was cancelled.
 */
export const isKeptWithdrawn = ({
  idempotencyKeyDigest,
  scheduleSlotKey,
}: QueuedRootExecution): boolean =>
  idempotencyKeyDigest !== undefined || scheduleSlotKey !== undefined;

/** What the holder of a schedule slot's key makes of `root`: refused when it is an erased root of the same tenant, else the slot is taken. */
export const slotTakenBy = (
  holder: QueuedRootExecution,
  isErased: boolean,
  root: QueuedRootExecution,
): SlotTaken | { readonly kind: "erased" } => {
  if (holder.tenantId !== root.tenantId) return { kind: "slot-taken", executionId: undefined };
  return isErased ? { kind: "erased" } : { kind: "slot-taken", executionId: holder.executionId };
};

/** What the root queue holds now (#1614): read once per metrics collection (`agboss.cluster.roots.*`). */
export interface RootExecutionQueueCounts {
  /** Live roots `Queued`: waiting for a worker to claim them. A queued shadow of an experiment (#1665) is not one. */
  readonly queued: number;
  /** Live roots `Running`: claimed by an instance, not yet ended or resting. */
  readonly running: number;
  /** Roots parked by `app.pause` before they began (#1890): no work until `app.unpause`. */
  readonly parked: number;
  /** `queuedAt` of the longest-waiting live `Queued` root; `undefined` when none is queued. */
  readonly oldestQueuedAt: Date | undefined;
  /** Rows of shadow executions' trees that are `Queued` (#1665): in none of the other numbers, which are live work's. */
  readonly queuedShadows: number;
}

/** Whether a root is parked (#1890): paused before it began. One that rests at a pause ended its claim, and has `endedAt`. */
export const isParkedRoot = (root: Pick<QueuedRootExecution, "status" | "endedAt">): boolean =>
  root.status === ExecutionRecordStatus.Paused && root.endedAt === undefined;

/** Whether no worker has the root: it waits in the queue, or is parked. */
export const isUnclaimedRoot = (root: Pick<QueuedRootExecution, "status" | "endedAt">): boolean =>
  root.status === ExecutionRecordStatus.Queued || isParkedRoot(root);

/** Whether a root is accepted and may still run: it waits in the queue, is parked, or a worker has it. */
export const isOpenRoot = (root: Pick<QueuedRootExecution, "status" | "endedAt">): boolean =>
  isUnclaimedRoot(root) || root.status === ExecutionRecordStatus.Running;

/** The `Queued` roots of one variant of an experiment that wait for one build or profile (#1665). */
export interface QueuedOfVariant {
  readonly experimentId: string;
  readonly variantId: string;
  readonly targetBuildId: string | undefined;
  readonly targetProfile: string | undefined;
  readonly isShadowDryRun: boolean;
  readonly queued: number;
  /** Since when the first of them waits. */
  readonly oldestQueuedAt: Date;
}

/** How many live roots of one variant of an experiment — or of its control — began and ended in one hour (#1665). */
export interface EndedOfVariant {
  readonly variantId: string;
  /** The start of the hour, on the clock (a whole number of hours since 1970). */
  readonly hourStartMs: number;
  readonly ended: number;
}

/** The hour `EndedOfVariant` counts by. */
export const ENDED_HOUR_MS = 3_600_000;

/** The statuses of a claimed root that has not ended: it runs, or rests at a pause its row says nothing more of. */
export const NOT_ENDED: readonly ExecutionRecordStatus[] = [
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
];

/** One page of the claimed or of the parked roots (#1614): its rows and where the next page starts, none at the end. */
export interface RunningRootPage {
  readonly items: readonly QueuedRootExecution[];
  readonly nextCursor?: string;
}

/** The depth of `roots`: what `countByStatus()` answers for these rows. */
export function rootCountsOf(roots: Iterable<QueuedRootExecution>): RootExecutionQueueCounts {
  let queued = 0;
  let running = 0;
  let parked = 0;
  let oldest: number | undefined;
  let queuedShadows = 0;
  for (const root of roots) {
    if (!isLiveRow(root)) {
      if (root.status === ExecutionRecordStatus.Queued) queuedShadows += 1;
      continue;
    }
    if (root.status === ExecutionRecordStatus.Running) running += 1;
    if (isParkedRoot(root)) parked += 1;
    if (root.status !== ExecutionRecordStatus.Queued) continue;
    // a shadow of an experiment (#1665) is no live backlog
    if (root.isShadowDryRun === true) continue;
    queued += 1;
    const at = root.queuedAt.getTime();
    oldest = oldest === undefined ? at : Math.min(oldest, at);
  }
  return {
    ...{ queued, running, parked, queuedShadows },
    oldestQueuedAt: oldest === undefined ? undefined : new Date(oldest),
  };
}

/** The order of the claims: the live roots before the shadows (#1665), the longest waiting first, then by id. */
export const rootClaimOrder = (left: QueuedRootExecution, right: QueuedRootExecution): number =>
  Number(isLiveRow(right)) - Number(isLiveRow(left)) ||
  left.queuedAt.getTime() - right.queuedAt.getTime() ||
  (left.executionId < right.executionId ? -1 : left.executionId > right.executionId ? 1 : 0);

/** Whether the row's business key has run out at `now` (`null` = never). */
export const isKeyExpired = (root: QueuedRootExecution, now: Date): boolean =>
  root.idempotencyExpiresAt !== undefined &&
  root.idempotencyExpiresAt !== null &&
  root.idempotencyExpiresAt.getTime() <= now.getTime();

/** Whether `stored` is the root a new row with the same business key replays: its key digest is either of the new row's. */
export const sameKey = (stored: QueuedRootExecution, next: QueuedRootExecution): boolean =>
  stored.tenantId === next.tenantId &&
  stored.idempotencyKeyDigest !== undefined &&
  (stored.idempotencyKeyDigest === next.idempotencyKeyDigest ||
    stored.idempotencyKeyDigest === next.previousKeyDigest);

/** Whether `stored` was queued for the very input of `next`: its fingerprint is either of the new row's. */
export const sameFingerprint = (stored: QueuedRootExecution, next: QueuedRootExecution): boolean =>
  stored.fingerprint !== undefined &&
  (stored.fingerprint === next.fingerprint || stored.fingerprint === next.previousFingerprint);

/** The row as the instance `instanceId` claimed it at `at`: `Running`, with who claimed it and when. */
export const claimedRoot = (
  root: QueuedRootExecution,
  instanceId: string,
  at: Date,
): QueuedRootExecution => ({
  ...root,
  status: ExecutionRecordStatus.Running,
  instanceId,
  claimedAt: at,
  isWaiting: undefined,
});

/** The row as its claim ended it at `at`: `status`, and nothing left of what the claim counted by (#1616). */
export const endedRoot = (
  root: QueuedRootExecution,
  status: ExecutionRecordStatus,
  at: Date,
): QueuedRootExecution => ({
  ...root,
  status,
  endedAt: at,
  isWaiting: undefined,
  fairCharge: undefined,
});

/** The row as a business key's digests and fingerprints leave it once it ran out: no key, a row that replays nothing. */
export const withoutKey = (root: QueuedRootExecution): QueuedRootExecution => ({
  ...root,
  idempotencyKeyDigest: undefined,
  previousKeyDigest: undefined,
  fingerprint: undefined,
  previousFingerprint: undefined,
  idempotencyExpiresAt: undefined,
});

/** The place of a variant's group among `queuedOfVariants`: its columns in order, an absent one first. */
export const variantRankOf = (of: Omit<QueuedOfVariant, "queued" | "oldestQueuedAt">): string =>
  [
    of.experimentId,
    of.variantId,
    of.targetBuildId ?? "",
    of.targetProfile ?? "",
    of.isShadowDryRun ? "1" : "0",
  ].join("\u0000");
