/**
 * The request of each attempt of a provider's HTTP call (#1618): its headers made anew before each attempt, and the
 * caller's bound on what of its answer is read.
 */

/** What a signal aborted with, as an error (a `TimeoutError` stays the one it is). */
export const abortErrorOf = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error("the request was aborted");

/** `promise`, or what `signal` aborted with, whichever comes first. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // nobody waits for it any more: its failure is no unhandled rejection, which would end the process
    promise.catch(() => undefined);
    return Promise.reject(abortErrorOf(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortErrorOf(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/**
 * A request whose headers are made afresh for each attempt (#1618): a SigV4 signature holds the time it was made
 * and the keys it was made with, so each attempt — a retry, one after a 429's pause, one that waited in the rate
 * limit's queue — is signed again just before it goes. The headers are made once the attempt's room is taken and
 * before its timeout starts, under the caller's own signal: a slow credential service is never the model's
 * timeout. A failure to make them (a credential service's outage, a `ModelProviderFailureError` that fails over)
 * ends the call with that error as it is: no attempt was made, so it is not retried and, outside a probe, the
 * breaker counts nothing; a half-open breaker's probe is settled as a failure (it cannot show the provider is back).
 * A cancel while they are made (the caller's signal, or `app.cancel`) tells the breaker nothing, as a cancel during
 * the send does. On a retry too: a failure to sign the second attempt ends the call with the credential's error
 * (it fails over), and the breaker never hears of the failure that was to be retried (a 503 before it).
 * Making them waits no longer than the credential service's own bounds (`metadataTimeout`, `exchangeTimeout` of
 * the auth descriptor) — the attempt's room in the rate limit is held that long at most — or until the caller leaves.
 */
export const HEADERS_PER_ATTEMPT = Symbol("the headers of each attempt");

/**
 * The most of an answer's body this fetch reads (#1618): a plain answer is read up to it and one byte more, a
 * refusal's text up to it — the caller's own bound, never one of the framework's: a request that sets none is
 * read whole.
 */
export const ANSWER_BYTES_AT_MOST = Symbol("the most of an answer's body that is read");

/**
 * The status of an answer its caller answers itself — it renews its credential and sends once more (review 0.1.4
 * M-2: Azure's Entra 401) — so not the provider's failure yet: the breaker is told nothing of it. The request sent
 * once renewed carries none, and its own answer is counted.
 */
export const RENEWED_ON_STATUS = Symbol("the status its caller renews its credential on");

/** The status the caller renews its credential on, when it set one. */
export const renewedOnStatusOf = (init: RequestInit | undefined): number | undefined =>
  init !== undefined && RENEWED_ON_STATUS in init
    ? (init as { readonly [RENEWED_ON_STATUS]: number })[RENEWED_ON_STATUS]
    : undefined;

/**
 * As `RENEWED_ON_STATUS`, for a caller whose expired credential shares its status with other refusals: whether an AWS
 * exception type (Bedrock's 403s) is one it renews its keys on.
 */
export const RENEWED_ON_TYPE = Symbol("the exception types its caller renews its credential on");

/** Whether the caller renews its credential on an answer of this exception type. */
export const isRenewedOnType = (init: RequestInit | undefined, type: string | undefined): boolean =>
  type !== undefined &&
  init !== undefined &&
  RENEWED_ON_TYPE in init &&
  (init as { readonly [RENEWED_ON_TYPE]: (type: string) => boolean })[RENEWED_ON_TYPE](type);

/** A `RequestInit` that makes its headers for each attempt (`HEADERS_PER_ATTEMPT`) and may bound its answer. */
export interface PerAttemptRequestInit extends RequestInit {
  readonly [HEADERS_PER_ATTEMPT]: () => Promise<Headers>;
  readonly [ANSWER_BYTES_AT_MOST]?: number;
  readonly [RENEWED_ON_TYPE]?: (type: string) => boolean;
}

export const isPerAttempt = (init: RequestInit | undefined): init is PerAttemptRequestInit =>
  init !== undefined && HEADERS_PER_ATTEMPT in init;

/** The caller's bound on the answer's body, when it set one. */
export const mostBytesOf = (init: RequestInit | undefined): number | undefined =>
  init !== undefined && ANSWER_BYTES_AT_MOST in init
    ? (init as { readonly [ANSWER_BYTES_AT_MOST]: number })[ANSWER_BYTES_AT_MOST]
    : undefined;

/** The request of the next attempt, and how it is readied (made anew) when it makes its headers per attempt. */
export interface AttemptRequest {
  readonly prepare: ((caller: AbortSignal) => Promise<void>) | undefined;
  readonly current: () => RequestInit | undefined;
}

/** The attempts' request of `init`: as it is, or with headers its `HEADERS_PER_ATTEMPT` makes before each attempt. */
export function attemptRequestOf(init: RequestInit | undefined): AttemptRequest {
  if (!isPerAttempt(init)) return { prepare: undefined, current: () => init };
  let current: RequestInit = init;
  return {
    prepare: async (caller) => {
      current = { ...init, headers: await untilAborted(init[HEADERS_PER_ATTEMPT](), caller) };
    },
    current: () => current,
  };
}
