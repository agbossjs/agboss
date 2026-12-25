import type { StepDescriptor } from "./execution-context.js";
import type { FrameSpec } from "./frame.js";
import { distinctKeyed, type KeyedEffect } from "./keyed-effects.js";

/**
 * Whose the effects of a step are (#1621): `Idempotency` answers a business key with what another execution did under it.
 * Such an effect is not this execution's to undo, so every call notes who made the effect it gave the step, where the answer
 * comes from, and the step's end reads the notes (`visit-entries.ts`). In process only: a step run again after a crash makes
 * its calls again and notes them anew, its own ones as replays of its own records.
 */

/** Whose an effect is, for the execution that got it. */
export enum EffectMaker {
  /** This execution made it, now or before a crash. */
  Own = "own",
  /** Another execution made it: its result was replayed, joined or reconciled here. */
  Other = "other",
  /** The record does not say who made it. */
  Unknown = "unknown",
}

/** One effect a step got through `Idempotency`. */
export interface MadeEffect {
  /** The effect's name, never its key or its value. */
  readonly name: string;
  readonly maker: EffectMaker;
  /** The execution that made it, when another did. */
  readonly executionId?: string | undefined;
  /** What finds its record again; none for one under the step's own key, one nothing keeps and another execution's. */
  readonly keyed?: KeyedEffect | undefined;
}

const visitSteps = new WeakMap<StepDescriptor, StepDescriptor>();

/** The step the notes are kept with: the node's visit, also for a part of it. */
const notedAt = (step: StepDescriptor): StepDescriptor => visitSteps.get(step) ?? step;

/** `part` is a tool call or a loop turn within `visit`: what it gets through `Idempotency` is noted as the visit's. */
export function noteAsPartOf(visit: StepDescriptor, part: StepDescriptor): void {
  visitSteps.set(part, notedAt(visit));
}

const notes = new WeakMap<StepDescriptor, Set<MadeEffect>>();

/** Notes an effect of the frame's step; the returned call takes the note back (the effect did not happen after all). */
export function noteEffect(frame: Pick<FrameSpec, "step">, effect: MadeEffect): () => void {
  const step = notedAt(frame.step);
  const made = notes.get(step) ?? new Set<MadeEffect>();
  notes.set(step, made);
  made.add(effect);
  return () => {
    made.delete(effect);
  };
}

/** The effect `name` made by `makerId` (`undefined`: not known), as the frame's execution sees it. */
export const effectMadeBy = (
  frame: Pick<FrameSpec, "execution">,
  name: string,
  makerId: string | undefined,
  keyed?: KeyedEffect,
): MadeEffect => {
  const kept = keyed === undefined ? {} : { keyed };
  if (makerId === undefined) return { name, maker: EffectMaker.Unknown, ...kept };
  return makerId === frame.execution.executionId
    ? { name, maker: EffectMaker.Own, ...kept }
    : { name, maker: EffectMaker.Other, executionId: makerId };
};

/** What the step got through `Idempotency`, in the order noted. */
export const effectsOfStep = (step: StepDescriptor): readonly MadeEffect[] => [
  ...(notes.get(notedAt(step)) ?? []),
];

const declined = new WeakMap<StepDescriptor, KeyedEffect[]>();

/** Notes a call the other system certainly refused: no effect of the step, but its undo may reach what is under the key. */
export function noteDeclined(frame: Pick<FrameSpec, "step">, effect: KeyedEffect): void {
  const step = notedAt(frame.step);
  const refused = declined.get(step) ?? [];
  declined.set(step, refused);
  refused.push({ ...effect, isDeclined: true });
}

/** The effects under a business key that are, or may be, the step's own: the made ones first, then the refused ones. */
export const keyedEffectsOf = (step: StepDescriptor): readonly KeyedEffect[] =>
  distinctKeyed([
    ...effectsOfStep(step).flatMap(({ keyed }) => keyed ?? []),
    ...(declined.get(notedAt(step)) ?? []),
  ]);

/** Notes a write of the step's own execution that nothing keeps (`Idempotency.fenced`): it counts as done, whatever becomes of it. */
export function noteOwnEffect(frame: FrameSpec | undefined, name: string): void {
  if (frame !== undefined)
    noteEffect(frame, effectMadeBy(frame, name, frame.execution.executionId));
}

const readCalls = new WeakMap<StepDescriptor, Set<string>>();

/** Records an outbound call `idempotencyKey` that the frame's step read or received an outcome for. */
export function noteReadCall(step: StepDescriptor, idempotencyKey: string): void {
  const owner = notedAt(step);
  const seen = readCalls.get(owner) ?? new Set<string>();
  readCalls.set(owner, seen);
  seen.add(idempotencyKey);
}

/** The outbound call keys the step read or received an outcome for during its run. */
export const readCallsOf = (step: StepDescriptor): ReadonlySet<string> =>
  readCalls.get(notedAt(step)) ?? new Set<string>();
