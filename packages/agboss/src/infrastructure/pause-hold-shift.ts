import { PauseStatus, type PauseRecord } from "./pause-record.js";
import { isAtOrBefore, isBefore } from "./instants.js";
import type { PauseTransition } from "./pause-transitions.js";

/**
 * The time a hold took is not counted (#1458, ADR-0040): when the framework lifts a hold, every open pause of
 * its tree has its deadline, its reminder and its total wait moved later by the time the tree was held — so a
 * deployment's fault takes nobody's time to answer and sets off no batch of `onExpired`. One pause changes in
 * one step and records the hold epoch it was shifted for (`shiftedHoldEpoch`), so a lift that died half way and
 * is retried shifts each pause once, never twice. The run's and a quorum's deadline (`boundAt`) never moves:
 * a shifted deadline is clamped to it.
 */

/** What a lift shifts by. */
export interface HoldShift {
  /** The time the tree was held: `liftAt - heldAt` (ms), latched once at the lift's start. */
  readonly delta: number;
  /** When the hold was raised: a pause already past its deadline then is not revived. */
  readonly heldAt: Date;
  /** The hold's epoch: a pause shifted for it, or a later one, is not shifted again. */
  readonly holdEpoch: number;
}

/** The take of a resolved pause (`Resolved → Taken`): the one change `markTaken` makes. */
export const takenChange = (pause: PauseRecord): PauseTransition | undefined =>
  pause.status === PauseStatus.Resolved
    ? { pause: { ...pause, status: PauseStatus.Taken }, notices: [] }
    : undefined;

const later = (at: Date, delta: number): Date => new Date(at.getTime() + delta);

/** A time moved later by the time held; `undefined` stays none. */
const movedBy = (at: Date | undefined, delta: number): Date | undefined =>
  at === undefined ? undefined : later(at, delta);

/** The shifted deadline: never past the run's (or a quorum's) deadline. */
const clampedTo = (moved: Date | undefined, bound: Date | undefined): Date | undefined =>
  moved !== undefined && bound !== undefined && isBefore(bound, moved) ? bound : moved;

/** The pause's deadline was at or before `heldAt`: it expired before the hold. */
const isExpiredBefore = ({ expiresAt }: PauseRecord, heldAt: Date): boolean =>
  expiresAt !== undefined && isAtOrBefore(expiresAt, heldAt);

/**
 * The change one pause takes at a lift, or `undefined` when it takes none: a pause that is not open, or one
 * already shifted for this epoch. A pause whose deadline was at or before `heldAt` is only marked (it expired
 * before the hold; nothing is revived). A reminder that the shifted deadline overtakes is cleared.
 */
export function holdShiftChange(pause: PauseRecord, shift: HoldShift): PauseTransition | undefined {
  if (pause.status !== PauseStatus.Pending) return undefined;
  if ((pause.shiftedHoldEpoch ?? 0) >= shift.holdEpoch) return undefined;
  const marked = { ...pause, shiftedHoldEpoch: shift.holdEpoch };
  if (isExpiredBefore(pause, shift.heldAt)) return { pause: marked, notices: [] };
  const expiresAt = clampedTo(movedBy(pause.expiresAt, shift.delta), pause.boundAt);
  const remind = movedBy(pause.remindAt, shift.delta);
  const isOvertaken =
    remind !== undefined && expiresAt !== undefined && !isBefore(remind, expiresAt);
  const maxExpiresAt = movedBy(pause.maxExpiresAt, shift.delta);
  return {
    pause: {
      ...marked,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      remindAt: isOvertaken ? undefined : remind,
      ...(maxExpiresAt === undefined ? {} : { maxExpiresAt }),
    },
    notices: [],
  };
}
