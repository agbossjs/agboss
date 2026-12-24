import type { FrameworkLog } from "../infrastructure/logger.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ProviderCalls } from "./calls/provider-calls.js";
import {
  providerBaseUrlOf,
  providerHeadersOf,
  providerKeyOf,
  providerParametersOf,
  providerSecretsOf,
} from "./provider-environment.js";
import type { ProviderConnection } from "./handler.js";
import type { KeptModelProviderOptions } from "./model-provider.decorator.js";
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
  const send = connection.send ?? ((input, init) => fetch(input, init));
  return {
    provider: options.name,
    baseUrl: providerBaseUrlOf(options, connection),
    apiKey: providerKeyOf(options, connection, connection.requireKeys),
    ...(headers === undefined ? {} : { headers }),
    ...(parameters === undefined ? {} : { parameters }),
    ...(secrets === undefined ? {} : { secrets }),
    environment: connection.env,
    ...(connection.clock === undefined ? {} : { clock: connection.clock }),
    ...(connection.log === undefined ? {} : { log: connection.log }),
    send,
    fetch: resilientFetch(resilienceOf(options, connection), send),
  };
}
