import type { PauseAssignee } from "../../channels/pause-contexts.js";
import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import type { ClockDuration } from "../../testing/clock.js";
import type { Milliseconds, WorkingDuration } from "../../units/index.js";
import { pauseScriptDataOf, type EvalPauseOptions, type EvalPauseScript } from "./pauses.js";

/**
 * What a turn's `pauses` script besides an answer (#886): time passing on the case's business clock —
 * a deadline that passes (`onExpired` decides, or the step fails with `StepError.PauseExpired`), a
 * reminder that falls due, a working calendar's hours — and a reassignment. Nothing waits in real
 * time: the business clock of the run is virtual (`@EvalSuite` cases pin it at `given.now`), while
 * the runtime's — leases, rate limits, timeouts — stays real.
 */

/** Time passes on the business clock: every timer due within it fires, in order. */
export interface EvalPassTime {
  readonly passTime: ClockDuration | Milliseconds;
  readonly reassign?: never;
  readonly target?: never;
  readonly decision?: never;
  readonly reply?: never;
}

/** What a reassignment changes (`app.reassignPause`): the destination of the open pause of its target. */
export interface EvalReassignOptions extends EvalPauseOptions {
  // `actor`: who asks, as the target's `permitReassign` and a delegated pause's channel know them.
  /** The target the pause waits under from now on (same kind and DTOs); absent: its own. */
  readonly to?: Class;
  /** The channel that carries it from now on. */
  readonly channel?: Class;
  /** Who it is for now. */
  readonly assignees?: readonly PauseAssignee[];
  /** How long it waits from now (virtual time: `hours(4)`, `workHours(8)`). */
  readonly timeout?: Milliseconds | WorkingDuration;
  /** Why, as the pause's chain of custody keeps it. */
  readonly reason?: string;
}

/** The open pause of `target` is moved to other assignees, another channel or another target. */
export interface EvalReassign {
  readonly target: Class;
  readonly reassign: EvalReassignOptions;
  readonly passTime?: never;
  readonly decision?: never;
  readonly reply?: never;
}

/** One step of a turn's pause script: an answer, time passing, a reassignment. */
export type EvalPauseStep = EvalPauseScript | EvalPassTime | EvalReassign;

/** Whether a step is time passing. */
export const isPassTime = (step: EvalPauseStep): step is EvalPassTime => "passTime" in step;

/** Whether a step is a reassignment. */
export const isReassign = (step: EvalPauseStep): step is EvalReassign => "reassign" in step;

/** Time passes on the business clock (`passTime("25h")`, `passTime(hours(25))`). */
export const passTime = (duration: ClockDuration | Milliseconds): EvalPassTime =>
  Object.freeze({ passTime: duration });

/** Moves the open pause of `target`: another assignee, channel or target, a new deadline. */
export function reassignPause(target: Class, options: EvalReassignOptions): EvalReassign {
  return Object.freeze({ target, reassign: Object.freeze({ ...options }) });
}

/** A step as plain data, its classes by `name`: what a case's hash reads. */
export function pauseStepDataOf(step: EvalPauseStep): Record<string, unknown> {
  if (isPassTime(step)) return { passTime: step.passTime };
  if (!isReassign(step)) return pauseScriptDataOf(step);
  const { to, channel, ...rest } = step.reassign;
  return {
    target: nameOf(step.target),
    reassign: {
      ...rest,
      ...(to === undefined ? {} : { to: nameOf(to) }),
      ...(channel === undefined ? {} : { channel: nameOf(channel) }),
    },
  };
}
