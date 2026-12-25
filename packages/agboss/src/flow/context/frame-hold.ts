import { isCutByCancel } from "../../app/cancel-cut.js";
import { isHandedOver } from "../../app/handed-over-error.js";
import type { UnknownEffect } from "../runtime/compensation/unknown-effects.js";
import { CallOutcomeUnknownError } from "../runtime/hold-errors.js";

/*
 * What a frame keeps of a hold (#1763), apart from the calls that ask the current frame (`step-hold.ts`): `frame.ts`
 * needs it, so this module must not reach `frame.ts` (an import cycle, as in `handed-over-error.ts`).
 */

/**
 * A hold a step met (#1763), kept for the whole of its tree's open frames: a component may catch the error and go on, so
 * the frame remembers it — every later `Idempotency` call of the step is refused with it, and the step ends with it
 * whatever the component returned or threw instead.
 */
export interface StepHold {
  error?: Error;
  /** The calls the step made and does not know the outcome of (#1843), by the step's call: a later answer to one takes it out. */
  unknown?: Map<string, UnknownCall>;
}

/** A call of a step that may have been carried out (#1843): `error` says why nobody knows. */
export interface UnknownCall extends UnknownEffect {
  readonly callId: string;
  /** The step's call it is (`stepIdentityOf`): made again in the same step, it is reconciled. */
  readonly identity: string;
  readonly error: Error;
  /** `KeptEffect.undoOf`: the step's key, when an undo depends on how the call ended. */
  readonly undoOf?: string | undefined;
  /** `KeptEffect.isAskable`: the step, run again, asks the other system how the call ended. */
  readonly isAskable?: true | undefined;
}

/** The calls a frame's work sent and has no end of yet (#1843), by the step's call: unknown ones once the frame ends. */
export type CallsUnderWay = Map<string, () => UnknownCall>;

/** The frame ends: what it sent and has no end of is of unknown outcome from now on, whatever becomes of the work it left. */
export function keptUnderWay(hold: StepHold, calls: CallsUnderWay): void {
  for (const [identity, callOf] of calls) (hold.unknown ??= new Map()).set(identity, callOf());
  calls.clear();
}

/** Whether the calls of a frame that ends are remembered: not when its execution stops, pauses or is handed over, for whoever goes on with it asks. */
export const isRemembered = (whole: AbortSignal, error?: unknown): boolean =>
  isCutByCancel(whole) || (!whole.aborted && !isHandedOver(error));

/** The hold the step is in: one it met, else the calls it left of unknown outcome. */
const holdIn = ({ error, unknown }: StepHold): Error | undefined =>
  error ??
  (unknown === undefined || unknown.size === 0
    ? undefined
    : new CallOutcomeUnknownError([...unknown.values()]));

/** Throws the hold the step met, whoever caught it; `of`: a call that may go on, for it asks what became of itself. */
export function assertNoHold(hold: StepHold, of?: string): void {
  const held = of !== undefined && hold.unknown?.has(of) === true ? hold.error : holdIn(hold);
  if (held !== undefined) throw held;
}

/**
 * What a frame ends with: the hold its step met instead of the error it threw — unless the step was handed over or its
 * whole execution aborted (`whole`: a cancel, a stop, a pause), which end the pass their own way. An abort of the frame's
 * work alone — a tool's timeout, a sibling's failure — ends nothing of what the step met (#1843).
 */
export const heldEndOf = (hold: StepHold, error: unknown, whole: AbortSignal): unknown =>
  whole.aborted || isHandedOver(error) ? error : (holdIn(hold) ?? error);
