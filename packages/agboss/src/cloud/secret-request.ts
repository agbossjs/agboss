import { AGBossError } from "../core/errors.js";
import { timeoutOn, type Clock } from "../infrastructure/clock.js";
import { untilAborted } from "../models/calls/per-attempt.js";
import type { Milliseconds } from "../units/index.js";
import { bytesWithin } from "./bounded-body.js";

/**
 * One request to a secret store (#1619): bounded in time on the clock and in bytes, no redirect (a credential goes to
 * the address it was meant for and nowhere else), and a failure that names the store and a status — never the body,
 * which may quote the secret, and never the platform's own error, which may quote a header.
 */

/** What a failed store request says (#906). */
export interface SecretStoreErrorOptions {
  /** What happened; names the store, never what it answered. */
  readonly message: string;
  /** The store's HTTP status; none when it never answered. */
  readonly status?: number | undefined;
  readonly cause?: unknown;
}

/** A store that did not give a secret: `status` is its HTTP status, none when it never answered. */
export class SecretStoreError extends AGBossError {
  static override readonly code = "cloud.secret-store-failed" as const;
  declare readonly code: typeof SecretStoreError.code;
  readonly status: number | undefined;

  constructor(options: SecretStoreErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "SecretStoreError";
    this.status = options.status;
  }
}

const OWN = new WeakSet<SecretStoreError>();

/** A failure of one of the framework's stores: its message is made of names, statuses and limits, so it may be shown. */
export function ownStoreError(options: SecretStoreErrorOptions): SecretStoreError {
  const error = new SecretStoreError(options);
  OWN.add(error);
  return error;
}

/** Whether `error` came from the framework's own stores: another store's message may quote what it was answered. */
export const isOwnStoreError = (error: SecretStoreError): boolean => OWN.has(error);

/** A secret and its envelope fit in a few kilobytes. */
const MOST_BYTES = 1024 * 1024;

export interface SecretRequest {
  readonly fetch: typeof fetch;
  readonly clock: Clock;
  readonly signal: AbortSignal;
  readonly timeout: Milliseconds;
  /** The store, for messages: `AWS Secrets Manager`. */
  readonly what: string;
  readonly url: string;
  readonly init: RequestInit;
}

/** The body of the store's 2xx answer, as text. */
export async function secretRequest(request: SecretRequest): Promise<string> {
  const { what } = request;
  const timer = timeoutOn(request.clock, request.timeout, () =>
    ownStoreError({
      message: `${what} did not answer within ${String(request.timeout)} ms`,
    }),
  );
  const signal = AbortSignal.any([request.signal, timer.signal]);
  try {
    const response = await untilAborted(
      request.fetch(request.url, { ...request.init, redirect: "error", signal }),
      signal,
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw ownStoreError({
        message: `${what} answered ${String(response.status)}`,
        status: response.status,
      });
    }
    const bytes = await untilAborted(bytesWithin(response, MOST_BYTES), signal);
    if (bytes === undefined)
      throw ownStoreError({
        message: `${what} answered more than ${String(MOST_BYTES)} bytes`,
      });
    return new TextDecoder().decode(bytes);
  } catch (error) {
    if (error instanceof SecretStoreError) throw error;
    if (timer.signal.aborted) throw timer.signal.reason;
    // no cause: the platform's error may quote a header's value
    throw ownStoreError({ message: `${what} could not be reached` });
  } finally {
    timer.release();
  }
}

/**
 * A credential the store is signed or authorised with, awaited until `signal` aborts: a failure of the chain (a metadata
 * service, STS, Google's token endpoint, an expired lease) is the store's failure, naming it; the failure is the cause.
 */
export async function withCredential<T>(
  what: string,
  signal: AbortSignal,
  get: () => Promise<T>,
): Promise<T> {
  try {
    return await untilAborted(get(), signal);
  } catch (cause) {
    if (cause instanceof SecretStoreError) throw cause;
    throw ownStoreError({ message: what + " credentials could not be had", cause });
  }
}
