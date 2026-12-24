import { secretSettled } from "../environments/secret-verdicts.js";
import { untilAborted } from "../models/calls/per-attempt.js";
import {
  isCarried,
  judged,
  type AnsweredRequest,
  type SentSecret,
} from "../models/secret-refusals.js";
import { isRecord } from "../models/calls/event-stream.js";
import { bytesWithin } from "./bounded-body.js";

/**
 * A request of an outbound MCP or A2A call whose credential a cloud store rotates (#1619): refused with a `401` by the server's
 * authentication, the secret is fetched again and the request goes once more, the very same one — its body, so its message id and
 * its idempotency key — with the value the store gives now.
 *
 * The call may move money, so nothing else is sent twice: no other status, no timeout, no dropped connection, no answer that
 * began, no `401` a server gave as its answer to the message, and nothing once the caller has left — looked at last when the second
 * request is ready to go, for its headers may take a token exchange to make. A server that did the work and then answers `401` gets
 * the same idempotency key again: it deduplicates it, or did not promise to.
 */

const HTTP_UNAUTHORIZED = 401;
/** How much of a `401`'s body is read to tell who answered it; a longer one is not taken for the authentication's. */
const MOST_REFUSAL_BYTES = 16_384;

/** Whether a body can be sent again as it was: a stream is read once. */
const isRepeatable = (body: unknown): boolean =>
  body === undefined || body === null || typeof body === "string" || body instanceof Uint8Array;

/** What `promise` gives, its failure too; nothing once `signal` has aborted. */
async function untilLeft<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  try {
    const value = await (signal === undefined ? promise : untilAborted(promise, signal));
    return signal?.aborted === true ? undefined : value;
  } catch (error) {
    if (signal?.aborted === true) return undefined;
    throw error;
  }
}

/** `promise`, or `otherwise` once `signal` aborts or it fails. */
async function unlessLeft<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  otherwise: T,
): Promise<T> {
  try {
    return await (signal === undefined ? promise : untilAborted(promise, signal));
  } catch {
    return otherwise;
  }
}

/** Whether a JSON body is an authentication's: none that answers a JSON-RPC message by its `id`, alone or in a batch, none of the mesh's (`mesh.*`). */
function isJsonOfAuthentication(body: unknown): boolean {
  if (Array.isArray(body)) return body.every(isJsonOfAuthentication);
  if (!isRecord(body)) return true;
  if ("jsonrpc" in body) return body.id === undefined || body.id === null;
  return !(typeof body.code === "string" && body.code.startsWith("mesh."));
}

const JSON_TYPE = /\bjson\b/i;
const EVENTS_TYPE = /^text\/event-stream\b/i;
/** How a text of events begins, whatever type it is sent with: a field of an event, or a comment. */
const EVENTS_TEXT = /^\s*(?:data|event|id|retry)?:/;
/** How a JSON object or list begins, whatever type it is sent with. */
const JSON_TEXT = /^\s*[[{]/;

/**
 * Whether a body is what a server's authentication answers: not an answer to the message (the server read it past its
 * authentication), and not the mesh's refusal of an envelope or a signature. What cannot be told — JSON that does not parse, events,
 * which only an answer to a message is sent as — is not.
 */
function isOfAuthentication(text: string, type: string): boolean {
  if (text.trim() === "") return true;
  if (JSON_TYPE.test(type) || JSON_TEXT.test(text)) return isJsonOfAuthentication(JSON.parse(text));
  return !EVENTS_TEXT.test(text);
}

/** Whether a `401` came from the server's authentication, before it read the message: the one refusal that proves nothing ran. */
async function isAuthenticationRefusal(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const type = response.headers.get("content-type") ?? "";
  // not read: a stream of events may never end
  if (EVENTS_TYPE.test(type)) return false;
  const read = bytesWithin(response.clone(), MOST_REFUSAL_BYTES).then(
    (bytes) => bytes !== undefined && isOfAuthentication(new TextDecoder().decode(bytes), type),
  );
  return await unlessLeft(read, signal, false);
}

/**
 * Waits for the fetches the refusal of `sent` started, and says whether one of them holds another value now, and none is gone.
 * `signal` cuts the wait: a caller that left has nothing more to send.
 */
export async function secretsRenewed(
  sent: readonly SentSecret[],
  signal?: AbortSignal,
): Promise<boolean> {
  const settled = Promise.all(sent.map((one) => secretSettled(one.secret, one.value)));
  await unlessLeft<unknown>(settled, signal, undefined);
  if (signal?.aborted === true) return false;
  try {
    return sent.map((one) => one.secret.reveal() !== one.value).includes(true);
  } catch {
    return false; // refused and not renewed: there is nothing to send
  }
}

/** The request as sent, with only the secrets its headers carried: one another header took the place of was never sent. */
function carriedBy(request: AnsweredRequest): AnsweredRequest {
  const headers = request.init?.headers;
  return { ...request, sent: request.sent.filter((one) => isCarried(one.value, { headers })) };
}

/** Whether the credential of a request is none of its secrets: `Authorization` holds another, and the secrets are headers beside it. */
const isBesideAnother = ({ init, sent }: AnsweredRequest): boolean =>
  sent.every((one) => one.isHeader) && new Headers(init?.headers).has("authorization");

/** What a server knows a repeated request by, when a header says it. */
const IDEMPOTENCY_HEADER = /^(?:x-)?idempotency-key$/i;

/** The idempotency keys the refused request carried: the second one carries them too, for what makes its headers may make another. */
export const keptKeysOf = (refused: AnsweredRequest | undefined): Record<string, string> =>
  Object.fromEntries(
    [...new Headers(refused?.init?.headers)].filter(([name]) => IDEMPOTENCY_HEADER.test(name)),
  );

/** Makes a request ready — its headers, which may take a while — and gives what sends it at once; `refused` is the one it repeats. */
export type ReadyRequest = (refused?: AnsweredRequest) => Promise<() => Promise<AnsweredRequest>>;

/** What the caller knows of its request besides how it is made. */
export interface RequestRules {
  /** Whether the request itself is not sent once the call has ended, as its repeat never is; absent: it is sent (a notice of the end). */
  readonly endsWithCall?: () => boolean;
  /** Why the request that was refused may not be sent again: the error the call fails with; `undefined`: it may. */
  readonly onceBecause?: (refused: AnsweredRequest) => Error | undefined;
}

/** The request `ready` makes, and its answer; not sent when the call it ends with has ended while it was made ready. */
async function firstOf(
  ready: ReadyRequest,
  signal: AbortSignal | undefined,
  rules: RequestRules,
): Promise<AnsweredRequest> {
  const send = await ready();
  if (rules.endsWithCall?.() === true) signal?.throwIfAborted();
  return carriedBy(await send());
}

/** What sends the request the authentication `refused` once more; `undefined` when it cannot be sent again, or no more. */
async function repeatOf(
  refused: AnsweredRequest,
  ready: ReadyRequest,
  signal: AbortSignal | undefined,
  rules: RequestRules,
): Promise<(() => Promise<AnsweredRequest>) | undefined> {
  if (!isRepeatable(refused.init?.body)) return undefined;
  const why = rules.onceBecause?.(refused);
  if (why !== undefined) throw why;
  if (!(await secretsRenewed(refused.sent, signal))) return undefined;
  return await untilLeft(ready(refused), signal);
}

/**
 * The answer to the request `ready` makes, made once more when the authentication refused it and the store has another value.
 * `signal` is the call's: once it aborts nothing more is sent, however far the second request is. An error answer comes back without
 * the secrets either request carried.
 */
export async function renewedOnce(
  ready: ReadyRequest,
  signal?: AbortSignal,
  rules: RequestRules = {},
): Promise<Response> {
  const first = await firstOf(ready, signal, rules);
  if (first.response.status !== HTTP_UNAUTHORIZED || first.sent.length === 0) return judged(first);
  const isAuthentication = await isAuthenticationRefusal(first.response, signal);
  // told before the wait for another value: it is what starts the fetch
  const refusal = judged(first, { isSure: isAuthentication && !isBesideAnother(first) });
  const send = isAuthentication ? await repeatOf(first, ready, signal, rules) : undefined;
  if (send === undefined) return refusal;
  const others = first.sent.map((one) => one.value);
  return judged(carriedBy(await send()), { others });
}
