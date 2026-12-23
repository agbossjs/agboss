import type { StreamDiscardReason, StreamStep } from "../types.js";

/**
 * What a run's stream sink hands the execution stream's recorder (#1613): the model's text as it was said — the tokens, never
 * the revealed text the caller's `onStream` hears — and the calls an agent makes. One `AttemptTap` per model call of
 * an agent's visit, which mirrors what its `AttemptStream` does with the text: hold it, release it, retract it.
 */
export interface AttemptTap {
  /** One token of the model's text, as said (before it is revealed for the caller). */
  push(token: string): void;
  /** The model call ended. */
  end(): void;
  /** The attempt is retracted (a judge, a fallback, a failure): what was recorded is retracted in the stream. */
  discard(reason: StreamDiscardReason): void;
  /** The held answer passed the checks: `finalText` is the answer as they read it. */
  release(finalText: string | undefined): void;
}

/** The recording of a run's stream. */
export interface StreamTap {
  /** The next model call of a visit. `isHeld`: its text waits for a blocking check. */
  attempt(step: StreamStep, isHeld: boolean): AttemptTap;
  /** A tool call of a visit (its name only). */
  toolCall(step: StreamStep, tool: string): void;
}
