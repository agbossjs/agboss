import type { Milliseconds } from "../units/index.js";

/**
 * Work a worker looked at and did not do (#786). It stays in its store and in every listing, and a claim and a sweep meet it as
 * before; only the wake demand leaves it out for a while, so that a pool at zero is not started again and again for what it has
 * just refused. A mark names the version of the row that was refused: once that version moves, the row counts again. A root's
 * version is its lease's epoch, so an answer to a root whose last attempt failed waits for the next attempt.
 */

/** Which piece of work was refused; each hides one clause of the wake demand and no other. */
export enum WakeRefusalKind {
  /** A running or parked root that this build may not continue. */
  Root = "root",
  /** The end of a root that was cancelled or stopped, or that ended with a pause left open, and that failed. */
  Ending = "ending",
  /** A queued root this build may not start. */
  QueuedRoot = "queued-root",
  /** A queued child this build may not run. */
  QueuedChild = "queued-child",
  /** A pause past its deadline that this build may not expire. */
  Expiry = "expiry",
  /** A reminder of a pause that this build may not continue. */
  Reminder = "reminder",
  /** A poll of a channel that polls no more. */
  Poll = "poll",
  /** A reassigned pause that could not be sent. */
  Resend = "resend",
  /** A notice to a recipient nobody lists. */
  Notice = "notice",
  /** An erasure that could not be finished. */
  Erasure = "erasure",
}

/** Why it was refused: a code, never a text that could hold data. */
export enum WakeRefusalReason {
  /** This build cannot continue or start it; another may. */
  Incompatible = "incompatible",
  /** This application has no such workflow, channel or listener. */
  Unknown = "unknown",
  /** It was tried and failed. */
  Failed = "failed",
  /** It waits for something: a key or a codec the refusing build lacks, or an undo. */
  Blocked = "blocked",
}

/** One piece of work, by its key in the demand's sources. */
export interface WakeRow {
  readonly kind: WakeRefusalKind;
  readonly tenantId: string;
  /** A root's, a queued root's or a queued child's execution id, a pause's id, `<pause id>:<recipient>`, an erasure's job id. */
  readonly rowId: string;
}

/** The work a worker claims, and finds what it may not take only by looking at what is left. */
export type WaitingKind =
  WakeRefusalKind.QueuedRoot | WakeRefusalKind.QueuedChild | WakeRefusalKind.Notice;

/** One row that waits for a claimer (`ExecutionLeaseRepository.findWaitingRows`). */
export interface WaitingRow extends WakeRow {
  readonly rootExecutionId: string;
  readonly version: string;
}

/** A page of them, in the order of `(tenantId, rowId)`. */
export interface WaitingPage {
  readonly items: readonly WaitingRow[];
  /** The `after` of the next page; none: this was the last. */
  readonly next?: string;
}

/** How long a refusal hides its row: `first`, doubled with each further refusal of the same version, `most` at the longest. */
export interface RefusalWait {
  readonly first: Milliseconds;
  readonly most: Milliseconds;
}

/** A refusal to keep (`ExecutionLeaseRepository.refuseWake`). */
export interface WakeRefusal extends WakeRow {
  /** The tree the row belongs to: its marks go with it. `""` for an erasure. */
  readonly rootExecutionId: string;
  readonly application: string;
  /** The build that refused and its rank: only its own pool is not woken. None: no pool is. */
  readonly build?: { readonly buildId: string; readonly buildSequence: number } | undefined;
  /** What `wakeVersionOf` said before the row was looked at. */
  readonly version: string;
  /** The version before the refuser's own claim moved it: a mark of it goes on, its attempts counted and its wait kept. */
  readonly versionBefore?: string | undefined;
  readonly reason: WakeRefusalReason;
  readonly wait: RefusalWait;
}

/** The rows that are hidden now, by kind and reason (`agboss.cluster.work.refused`). */
export interface RefusedWork {
  readonly kind: WakeRefusalKind;
  readonly reason: WakeRefusalReason;
  readonly count: number;
}

/** The wait after the `attempts`th refusal of one version. */
export const refusalWaitOf = (attempts: number, { first, most }: RefusalWait): number =>
  Math.min(most, first * 2 ** (attempts - 1));

/** A mark as a store finds it before it writes the next one. */
export interface KnownRefusal {
  readonly version: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  /** `0`: a mark for every build. */
  readonly buildSequence: number;
}

/** The mark `refusal` leaves at `now` over the `known` one. One that still hides keeps its wait and takes the version only. */
export function refusalOver(
  known: KnownRefusal | undefined,
  { version, versionBefore, build, wait }: WakeRefusal,
  now: number,
): { readonly isKept: boolean; readonly attempts: number; readonly nextAttemptAt: number } {
  const isSame =
    known !== undefined &&
    (known.version === version || known.version === versionBefore) &&
    known.buildSequence === (build?.buildSequence ?? 0);
  if (isSame && known.nextAttemptAt > now) return { ...known, isKept: true };
  const attempts = isSame ? known.attempts + 1 : 1;
  return { isKept: false, attempts, nextAttemptAt: now + refusalWaitOf(attempts, wait) };
}

/** The row id of one recipient's notices of a pause. */
export const noticeRowId = (pauseId: string, recipient: string): string =>
  `${pauseId}:${recipient}`;
