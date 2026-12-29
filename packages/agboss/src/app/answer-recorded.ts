import type { ResumeRequest } from "./types.js";

/**
 * Who hears that the answer of an `app.resume` is recorded on its pause, while the call itself goes on until the tree's next
 * rest (#1609): the A2A listener, which answers a follow-up at that moment. Kept by the request, never an option of the call.
 */
const listeners = new WeakMap<ResumeRequest, () => void>();

/** Calls `told` once the answer of `request` is recorded; never when it is refused. */
export function onAnswerRecorded(request: ResumeRequest, told: () => void): void {
  listeners.set(request, told);
}

/** Says that the answer of `request` is recorded. */
export function answerRecorded(request: ResumeRequest): void {
  listeners.get(request)?.();
}
