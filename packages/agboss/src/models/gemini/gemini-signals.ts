import type { StreamSignal } from "../calls/event-stream.js";
import { ModelFailure } from "../model-failure.js";
import { isRecord } from "./gemini-json.js";

/**
 * What a Gemini stream's events say (#1518), for the guard that reads every streamed answer: an event
 * carries content (text, thinking or a function call), a `finishReason` ends the answer — Gemini's stream
 * has no `[DONE]` —, and a prompt the model refused (`promptFeedback.blockReason`) ends it as well.
 */

const CONTENT: StreamSignal = { kind: "content" };
const END: StreamSignal = { kind: "end" };

/** Whether a part is something the user is shown or the loop acts on: text, thinking, a function call. */
function carriesContent(part: unknown): boolean {
  if (!isRecord(part)) return false;
  return (typeof part.text === "string" && part.text !== "") || isRecord(part.functionCall);
}

/** Whether a candidate carries content. */
const hasContent = (candidate: unknown): boolean => {
  const content = isRecord(candidate) ? candidate.content : undefined;
  const parts = isRecord(content) ? content.parts : undefined;
  return Array.isArray(parts) && parts.some(carriesContent);
};

/** Whether a candidate says why it ended. */
const hasFinish = (candidate: unknown): boolean => {
  const reason = isRecord(candidate) ? candidate.finishReason : undefined;
  return typeof reason === "string" && reason !== "" && reason !== "FINISH_REASON_UNSPECIFIED";
};

/** Whether the prompt was refused: no candidate will follow. */
function isBlocked(event: Record<string, unknown>): boolean {
  const feedback = event.promptFeedback;
  const reason = isRecord(feedback) ? feedback.blockReason : undefined;
  return typeof reason === "string" && reason !== "";
}

/**
 * The signals of a Gemini event; `undefined` for an event that is no Gemini one (an OpenAI chunk), which
 * the other dialects read.
 */
export function geminiSignalsOf(event: Record<string, unknown>): StreamSignal[] | undefined {
  const { candidates } = event;
  const isGemini =
    Array.isArray(candidates) || isRecord(event.promptFeedback) || isRecord(event.usageMetadata);
  if (!isGemini) return undefined;
  // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no candidates is no candidate: neither content nor a finish
  const list: unknown[] = Array.isArray(candidates) ? candidates : [];
  return [
    ...(list.some(hasContent) ? [CONTENT] : []),
    ...(list.some(hasFinish) || isBlocked(event) ? [END] : []),
  ];
}

/** Google's status words that are the provider's failure, with what each is. */
const FAILURE_OF_STATUS: Readonly<Record<string, ModelFailure>> = {
  RESOURCE_EXHAUSTED: ModelFailure.RateLimited,
  DEADLINE_EXCEEDED: ModelFailure.Timeout,
  UNAVAILABLE: ModelFailure.ServerError,
  INTERNAL: ModelFailure.ServerError,
  UNKNOWN: ModelFailure.ServerError,
};

/** Google's status words of a request that is wrong: no failure of the provider. */
const REQUEST_STATUSES: ReadonlySet<string> = new Set([
  "INVALID_ARGUMENT",
  "FAILED_PRECONDITION",
  "OUT_OF_RANGE",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "CANCELLED",
]);

/**
 * The failure of a Gemini `{ error: { code, status, message } }`: `RESOURCE_EXHAUSTED` is a rate limit,
 * `UNAVAILABLE` and `INTERNAL` a server's, `DEADLINE_EXCEEDED` a timeout, any request error none. `null`
 * for an error that names no Google status, which the other dialects read by its code.
 */
export function geminiFailureOf(error: Record<string, unknown>): ModelFailure | undefined | null {
  const status = String(error.status);
  if (Object.hasOwn(FAILURE_OF_STATUS, status)) return FAILURE_OF_STATUS[status];
  return REQUEST_STATUSES.has(status) ? undefined : null;
}
