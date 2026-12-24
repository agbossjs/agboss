import type { FrameworkLog } from "../infrastructure/logger.js";
import type { Clock } from "../infrastructure/clock.js";
import { SecretUnavailableError } from "../environments/secret-runtime.js";
import { ModelProviderFailureError } from "./transport/failure-error.js";
import { ModelFailure } from "./model-failure.js";
import type { ProviderCalls } from "./calls/provider-calls.js";
import {
  providerBaseUrlOf,
  providerHeadersOf,
  providerKeyOf,
  providerParametersOf,
  providerLiveSecretsOf,
  providerSecretsOf,
} from "./provider-environment.js";
import type { ProviderConnection } from "./handler.js";
import type { KeptModelProviderOptions } from "./model-provider.decorator.js";
import { credentialRefused, refusalsOf, sentOf } from "./secret-refusals.js";
import { wireHeadersOf } from "./wire-headers.js";
import { isPerAttempt } from "./calls/per-attempt.js";
import { resilientFetch, type ProviderFetch, type ResilienceOptions } from "./resilient-fetch.js";

/** How connections are made: the environments, whether keys must be set, the shared calls, the raw client. */
export interface ConnectionOptions {
  /** The process: the variables the drivers' references are read from. */
  readonly env: NodeJS.ProcessEnv;
  /** False for `agboss gate check --models`: model lists are public, a missing key is not a problem there. */
  readonly requireKeys: boolean;
  /**
   * The instance's rate limits, 429 pauses and breakers (`RateLimitRepository`, its clock); absent =
   * none of them (the model check, a recording).
   */
  readonly calls?: ProviderCalls;
  /** The raw HTTP client under retries and breakers. Default: global fetch. */
  readonly send?: ProviderFetch;
  /** The framework's log: what a driver says once (review 0.1.4 M-5). Absent: nothing is said. */
  readonly log?: FrameworkLog | undefined;
  /** The application's clock: timeouts, waits between attempts. Default: the system's. */
  readonly clock?: Clock;
}

/**
 * What every call of a provider runs under — HTTP or a transport (#385): its timeout, retry
 * policy, rate limit and breaker (the last two only with the instance's shared calls).
 */
export function resilienceOf(
  options: KeptModelProviderOptions,
  connection: Pick<ConnectionOptions, "calls" | "clock">,
): ResilienceOptions {
  const { calls } = connection;
  const gate = calls?.gateOf(options.name, options.rateLimitPolicy);
  // a JS project may hand `null` for none
  const breakerPolicy = options.circuitBreakerPolicy ?? undefined;
  return {
    provider: options.name,
    timeout: options.timeout,
    // a decisions driver does not stream: its `timeout` bounds the whole call
    maxStreamDuration: options.maxStreamDuration ?? options.timeout,
    // no retryPolicy: no retry (#1313)
    retryPolicy: options.retryPolicy,
    ...(calls === undefined || breakerPolicy === undefined
      ? {}
      : { breaker: calls.breakerOf(options.name, breakerPolicy) }),
    ...(gate === undefined ? {} : { gate }),
    ...(connection.clock === undefined ? {} : { clock: connection.clock }),
  };
}

/**
 * A provider's connection: its base URL, its key from its driver's references, `fetch` with
 * its timeout, rate limit, retry policy and circuit breaker. A transport provider's has no base URL
 * (`""`) and no key. While the breaker is open the chat model calls its fallback (`FallbackChatModel`).
 */
export function connectionOf(
  options: KeptModelProviderOptions,
  connection: ConnectionOptions,
): ProviderConnection {
  const headers = providerHeadersOf(options, connection);
  const parameters = providerParametersOf(options, connection);
  const secrets = providerSecretsOf(options, connection, connection.requireKeys);
  const raw = connection.send ?? ((input, init) => fetch(input, init));
  const checked = checkedHeadersOf(raw, options.name);
  const secretsNow = () => providerLiveSecretsOf(options, connection);
  const sentNow = () => sentOf(secretsNow());
  const send: ProviderFetch = (input, init) => refusalsOf(checked, sentNow())(input, init);
  const resilience = resilienceOf(options, connection);
  // read at every access, never kept: what a cloud store rotates — the key, the driver's secrets, its headers — is the next
  // call's (#1619); a missing one fails here, at start. A rotating secret that cannot be renewed is the provider's failure.
  const keyOf = (): string | undefined =>
    liveRead(() => providerKeyOf(options, connection, connection.requireKeys));
  keyOf();
  const made: ProviderConnection = {
    provider: options.name,
    baseUrl: providerBaseUrlOf(options, connection),
    get apiKey() {
      return keyOf();
    },
    ...(parameters === undefined ? {} : { parameters }),
    environment: connection.env,
    credentialRefused: (credential) => {
      credentialRefused(secretsNow(), credential);
    },
    secretValues: () => sentNow().map((one) => one.value),
    ...(connection.clock === undefined ? {} : { clock: connection.clock }),
    ...(connection.log === undefined ? {} : { log: connection.log }),
    send,
    // the caller made its headers just now: a wait in the queue or between attempts changes the secret, not what they hold;
    // headers made anew for each attempt hold what is current then
    fetch: (input, init) =>
      resilientFetch(resilience, isPerAttempt(init) ? send : refusalsOf(checked, sentNow()))(
        input,
        init,
      ),
  };
  // a getter in an object literal is read when it is spread: these are defined on the object itself, read at every access
  if (headers !== undefined)
    Object.defineProperty(made, "headers", {
      enumerable: true,
      get: () => liveRead(() => providerHeadersOf(options, connection)),
    });
  if (secrets !== undefined)
    Object.defineProperty(made, "secrets", {
      enumerable: true,
      get: () => liveRead(() => providerSecretsOf(options, connection, connection.requireKeys)),
    });
  return made;
}

/** A read of a rotating secret: when the store cannot renew a refused one, the provider failed (a network failure: it may recover). */
function liveRead<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof SecretUnavailableError)
      throw new ModelProviderFailureError({ failure: ModelFailure.NetworkError, cause: error });
    throw error;
  }
}

/** `send`, refusing a header the platform cannot carry before it does: its error quotes the value, which may be a key. */
const checkedHeadersOf =
  (send: ProviderFetch, provider: string): ProviderFetch =>
  async (input, init) => {
    wireHeadersOf(init?.headers, provider);
    return await send(input, init);
  };
