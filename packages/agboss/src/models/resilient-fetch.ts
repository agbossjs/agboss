import { bytesUpTo } from "../cloud/bounded-body.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import type { CircuitBreaker } from "./circuit-breaker.js";
import { readAsStream } from "./calls/json-as-stream.js";
import {
  guardedAwsEventStream,
  guardedEventStream,
  type Idle,
  type StreamEnd,
} from "./calls/event-stream-guard.js";
import { runModelCall, type ResilienceOptions } from "./calls/attempt-runner.js";
import type { Attempt, AttemptCarrier, AttemptRun, ProviderFetch } from "./calls/model-call.js";
import { bodyTextOf, refusalOfResponse } from "./calls/input-refusal.js";
import {
  attemptRequestOf,
  mostBytesOf,
  renewedOnStatusOf,
  untilAborted,
} from "./calls/per-attempt.js";
import { requestSpendOf } from "./transport/answered-chat.js";
import { billedAnswer, isPage } from "./transport/billed-answer.js";
import { releasedAtBodyEnd } from "./calls/response-usage.js";
import {
  failureOfError,
  failureOfStatus,
  refusalOfStatus,
  retryAfterOf,
  type ModelFailure,
} from "./model-failure.js";

export type { ProviderFetch } from "./calls/model-call.js";
export {
  ANSWER_BYTES_AT_MOST,
  HEADERS_PER_ATTEMPT,
  RENEWED_ON_STATUS,
  type PerAttemptRequestInit,
} from "./calls/per-attempt.js";
export type { ResilienceOptions } from "./calls/attempt-runner.js";

const isEventStream = (response: Response): boolean =>
  response.headers.get("content-type")?.includes("text/event-stream") === true;

/** Whether an answer is Bedrock's binary `application/vnd.amazon.eventstream` (#1618). */
const isBinaryEventStream = (response: Response): boolean =>
  response.headers.get("content-type")?.includes("application/vnd.amazon.eventstream") === true;

/**
 * A 2xx answer: its provider billed it, also when its body breaks off or stalls (review 0.1.4 H1) — a streamed one
 * fails its attempt only before its first content, so its input is what is known.
 */
const isAnswer = (response: Response): boolean => response.ok && !isPage(response);

/** What a streamed call's end means to the breaker (#1005): its success or failure is told at the end. */
const toldTo =
  (breaker: CircuitBreaker | undefined) =>
  async (end: StreamEnd): Promise<void> => {
    if (end === "completed") await breaker?.recordSuccess();
    if (end === "failed") await breaker?.recordFailure();
  };

/** A streamed answer's attempt (#1005): read up to its first content, then watched to its end. */
async function streamedAttempt(
  response: Response,
  caller: AbortSignal | null | undefined,
  breaker: CircuitBreaker | undefined,
  idle: Idle,
): Promise<Answered> {
  const watch = {
    settle: toldTo(breaker),
    aborted: () => caller?.aborted === true,
    idle,
  };
  const guarded = isBinaryEventStream(response)
    ? await guardedAwsEventStream(response, watch)
    : await guardedEventStream(response, watch);
  if (guarded.failure !== undefined) {
    return { kind: "answered", answer: guarded.response, failure: guarded.failure };
  }
  return guarded.watched
    ? { kind: "answered", answer: guarded.response, settledAtEnd: true }
    : { kind: "answered", answer: guarded.response };
}

/** Whether a body that says no content type is a page: its first character past the white space is `<`. */
const opensAsMarkup = (bytes: ArrayBuffer | Uint8Array): boolean =>
  /^\s*</.test(new TextDecoder().decode(bytes.slice(0, 64)));

/**
 * The answer with its body read whole, under `signal` (the attempt's timeout and the caller's own):
 * a body that stalls fails the attempt as a timeout. A body-less answer is as it is. Under the caller's
 * bound (`ANSWER_BYTES_AT_MOST`) no more than the bound and one byte is read: the caller tells a body
 * that ran past it.
 */
async function bufferedWithin(
  response: Response,
  signal: AbortSignal,
  mostBytes: number | undefined,
): Promise<Response> {
  if (response.body === null) return response;
  try {
    const bytes = await untilAborted<ArrayBuffer | Uint8Array>(
      mostBytes === undefined ? response.arrayBuffer() : bytesUpTo(response, mostBytes),
      signal,
    );
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    if (!headers.has("content-type") && opensAsMarkup(bytes))
      headers.set("content-type", "text/html");
    const { status, statusText } = response;
    return new Response(bytes, { status, statusText, headers });
  } catch (error) {
    await response.body.cancel().catch(() => undefined);
    throw error;
  }
}

/** An attempt that has an answer (a failed one too). */
type Answered = Extract<Attempt<Response>, { readonly kind: "answered" }>;

/** What an answer is to the attempt: its failure (and `Retry-After`), a streamed body watched, or a plain answer. */
async function outcomeOf(
  response: Response,
  failure: ModelFailure | undefined,
  caller: AbortSignal | null | undefined,
  clock: Clock,
  breaker: CircuitBreaker | undefined,
  limits: AttemptRun,
  signal: AbortSignal,
  mostBytes: number | undefined,
): Promise<Answered> {
  if (failure === undefined && (isEventStream(response) || isBinaryEventStream(response))) {
    return await streamedAttempt(response, caller, breaker, {
      clock: limits.clock,
      timeout: limits.timeout,
      total: { startedAt: limits.startedAt, limit: limits.maxStreamDuration },
    });
  }
  // a plain answer's body is read here, under the attempt's timeout: a stall after the headers
  // times the attempt out like one before them, and is retried as such (#1125)
  if (failure === undefined)
    return { kind: "answered", answer: await bufferedWithin(response, signal, mostBytes) };
  return {
    kind: "answered",
    answer: response,
    failure,
    retryAfter: retryAfterOf(response, clock.now().getTime()),
  };
}

/**
 * A response that is no failure: the answer, unless it is a 4xx that says the model cannot take an
 * input - no failure of the provider either, but a refusal that is never retried (#899).
 */
async function refusedBy(
  response: Response,
  provider: string,
  init: RequestInit | undefined,
): Promise<Attempt<Response> | undefined> {
  const body = typeof init?.body === "string" ? init.body : undefined;
  const refused = await refusalOfResponse(response, {
    provider,
    body,
    mostBytes: mostBytesOf(init),
  });
  if (refused === undefined) return undefined;
  // Stryker disable next-line OptionalChaining: a refused answer has a body: its refusal was read from it
  await response.body?.cancel();
  return { kind: "rejected", error: refused };
}

const HTTP_FORBIDDEN = 403;

/**
 * The attempt, told what an error status that is no retried failure means to the breaker: the status its caller
 * renews its credential on is the request's own refusal (nothing told), until the renewed request's answer.
 */
async function withRefusal(
  attempt: Answered,
  status: number,
  init: RequestInit | undefined,
): Promise<Answered> {
  // Stryker disable next-line StringLiteral: equivalent: the breaker is told only of "provider" (a failure) or of no refusal (a success); any other value tells it nothing, as "request" does
  if (status === renewedOnStatusOf(init)) return { ...attempt, refusal: "request" };
  const mostBytes = mostBytesOf(init);
  const body =
    status >= HTTP_FORBIDDEN
      ? await bodyTextOf(attempt.answer.clone(), mostBytes).catch(() => undefined)
      : undefined;
  return { ...attempt, refusal: refusalOfStatus(status, body) };
}

/**
 * One HTTP request as the attempts' carrier: its status says the failure, its headers `Retry-After`;
 * a streamed answer (#1005) is read up to its first content — an `{error}` there fails the attempt
 * like the same status — and its end tells the breaker.
 */
function httpCarrier(
  provider: string,
  send: ProviderFetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  clock: Clock,
  breaker: CircuitBreaker | undefined,
): AttemptCarrier<Response> {
  const mostBytes = mostBytesOf(init);
  const request = attemptRequestOf(init);
  return {
    prepare: request.prepare,
    send: async (signal, limits): Promise<Attempt<Response>> => {
      try {
        const sent = await send(input, { ...request.current(), signal });
        const failure = failureOfStatus(sent.status);
        // a refusal of an input is a status no failure has (400, 404, 422): it is read on those only
        const refused = await refusedBy(sent, provider, init);
        if (refused !== undefined) return refused;
        // a streamed request answered 200 without events (#1049): JSON is told as a stream (a failure, not ok, as it is)
        const response = await readAsStream(sent, init);
        const attempt = await billedAnswer(
          () => (isAnswer(response) ? requestSpendOf(init) : undefined),
          () =>
            outcomeOf(response, failure, init?.signal, clock, breaker, limits, signal, mostBytes),
        );
        // a failure's body is not read here: it may never end, and the call is retried or ends as it is
        return failure === undefined ? await withRefusal(attempt, sent.status, init) : attempt;
      } catch (error) {
        if (init?.signal?.aborted === true) throw error;
        return { kind: "threw", error, failure: failureOfError(error) };
      }
    },
    hold: (response, release) => releasedAtBodyEnd(response, release),
    drop: async (response) => {
      await response.body?.cancel();
    },
  };
}

/**
 * A provider's HTTP client: every request through the one attempt runner (`runModelCall`) — the
 * retry policy, the rate limit and its 429 pause, the breaker.
 */
export function resilientFetch(options: ResilienceOptions, send: ProviderFetch): ProviderFetch {
  const clock = options.clock ?? systemClock;
  return (input, init) =>
    runModelCall(
      options,
      httpCarrier(options.provider, send, input, init, clock, options.breaker),
      init?.signal,
    );
}
