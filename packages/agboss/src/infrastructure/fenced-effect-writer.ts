import { effectMadeBy, noteEffect } from "../flow/context/effect-makers.js";
import type { FrameSpec } from "../flow/context/frame.js";
import { isStoreOutcomeUnknown } from "./store-call-timeout.js";
import type { EffectKey, FencedEffectOrigin } from "./effect-key.js";
import {
  assertNotUndone,
  EffectUndoState,
  otherVisitOf,
  Reliance,
  reliantOf,
  type RelianceRequest,
  type VisitOfStep,
  type EffectReliance,
  type EffectUndoFacts,
} from "./effect-undo.js";
import { noteEffectUndoTarget } from "./effect-undo-read.js";
import { effectUndone } from "./idempotency-errors.js";
import { keyedEffectOf, KeyedEffectKind } from "../flow/context/keyed-effects.js";
import { replayedFromOf, storedOriginOf, type StoredKeyFacts } from "./fenced-effect-key.js";

/** Who wrote a stored effect, as its replay tells it (#1621). */

/** What a replay of a stored row says of who wrote it (#1621, exported for stores outside the core): part of the call's outcome. */
export type ReplayWriter =
  { readonly replayedFrom?: FencedEffectOrigin } | { readonly isWriterUnknown: true };

/** What a store reads of a row besides its token: the facts of the key that wrote it, and those of its undo (#1621). */
export interface StoredEffectFacts extends StoredKeyFacts, EffectUndoFacts {
  /** The row's text: `""` once a row marked for its undo expired. */
  readonly result?: string | null | undefined;
}

/**
 * Refuses a row that is undone (`IdempotencyError.EffectUndone`); then `replayedFromOf`, and that nobody knows who wrote the row when it stands under a business key without its step: another
 * execution may have, so nothing undoes it on its own.
 */
export function replayWriterOf(key: EffectKey, stored: StoredEffectFacts): ReplayWriter {
  const undoState = stored.result === "" ? EffectUndoState.Begun : stored.undoState;
  if (undoState !== undefined)
    try {
      assertNotUndone(key, undoState, storedOriginOf(stored.origin)?.executionId);
    } catch (error) {
      noteEffectUndoTarget(error, { kind: "fenced", key });
      throw error;
    }
  const replayedFrom = replayedFromOf(key, stored);
  if (replayedFrom !== undefined) return { replayedFrom };
  const hasStep = stored.origin !== undefined && stored.origin !== null;
  return key.businessKey === undefined || hasStep ? {} : { isWriterUnknown: true };
}

/** What a call's outcome says of the writer. */
interface WrittenOutcome {
  readonly replayedFrom?: FencedEffectOrigin | undefined;
  readonly isWriterUnknown?: true | undefined;
}

/** Who wrote what the call of `follower` got by joining the one of `leader`. */
export const writerOfJoined = (
  follower: EffectKey,
  leader: EffectKey,
  { isWriterUnknown, replayedFrom }: WrittenOutcome,
): ReplayWriter =>
  isWriterUnknown === true
    ? { isWriterUnknown }
    : // only calls of one fingerprint join
      replayWriterOf(follower, {
        fingerprint: follower.fingerprint,
        origin: replayedFrom ?? leader.origin,
      });

/** The execution whose the outcome is; `undefined`: not known. */
const writerOf = (
  { isWriterUnknown, replayedFrom }: WrittenOutcome,
  own: string,
): string | undefined =>
  isWriterUnknown === true ? undefined : (replayedFrom?.executionId ?? own);

/** The execution that made an effect, and which other visit when that is the asking one's own. */
interface MadeBy {
  readonly by: string | undefined;
  readonly visit: VisitOfStep | undefined;
}

function madeByOf(key: EffectKey, outcome: WrittenOutcome, own: string): MadeBy {
  const by = writerOf(outcome, own);
  return { by, visit: by === own ? otherVisitOf(key, outcome.replayedFrom) : undefined };
}

/** Notes for the frame's step whose the effect is (#1621); the returned call takes the note back. */
function noted(
  key: EffectKey,
  frame: FrameSpec | undefined,
  by: string | undefined,
  visit?: VisitOfStep,
): () => void {
  if (frame === undefined) return () => undefined;
  const keyed = keyedEffectOf(key, KeyedEffectKind.Write, by, visit);
  return noteEffect(frame, effectMadeBy(frame, key.name, by, keyed));
}

/** A call of `runOnce`, and the note of who relies on its record. */
export interface ReliedCall<TOutcome> {
  readonly run: () => Promise<TOutcome>;
  readonly relyOn: (request: RelianceRequest) => Promise<EffectReliance<TOutcome>>;
}

/**
 * The outcome of a call, noted for its step (#1621): its own effect, or one that may have happened — and another execution's only
 * once the record says that this one relies on it. An effect that is undone is refused; one whose record went is made anew.
 */
export async function givenInStep<TOutcome extends WrittenOutcome & { readonly token: number }>(
  key: EffectKey,
  frame: FrameSpec | undefined,
  call: ReliedCall<TOutcome>,
): Promise<TOutcome> {
  const own = frame?.execution.executionId ?? reliantOf(key).executionId;
  const isAsked = ({ by, visit }: MadeBy): boolean =>
    key.businessKey !== undefined &&
    (by !== own || (visit !== undefined && key.isCompensation !== true));
  for (;;) {
    const outcome = await call.run().catch((error: unknown) => {
      // the store did not say whether it was written: it counts as done
      if (isStoreOutcomeUnknown(error)) noted(key, frame, own);
      throw error;
    });
    // noted first: whatever becomes of the note in the store, the effect is not this step's own
    const made = madeByOf(key, outcome, own);
    const takeBack = noted(key, frame, made.by, made.visit);
    if (!isAsked(made)) return outcome;
    const answer = await call.relyOn(made.by === own ? { isOwnExecution: true } : {});
    // the very record the outcome is of; one made anew meanwhile is asked again
    const isSame =
      answer.reliance === Reliance.Relied &&
      answer.record.token === outcome.token &&
      writerOf(answer.record, own) === made.by;
    if (isSame) return outcome;
    takeBack();
    if (answer.reliance === Reliance.Undone) {
      const error = effectUndone({ effect: key.name, businessKeyHash: key.businessKeyHash });
      noteEffectUndoTarget(error, { kind: "fenced", key });
      throw error;
    }
  }
}
