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
 * began, no `401` a server gave as its answer to the message, and nothing once the caller has left. A server that did the work and
 * then answers `401` gets the same idempotency key again: it deduplicates it, or did not promise to.
 */

const HTTP_UNAUTHORIZED = 401;
/** How much of a `401`'s body is read to tell who answered it; a longer one is not taken for the authentication's. */
const MOST_REFUSAL_BYTES = 16_384;

/** Whether a body can be sent again as it was: a stream is read once. */
const isRepeatable = (body: unknown): boolean =>
  body === undefined || body === null || typeof body === "string" || body instanceof Uint8Array;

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

/**
 * Whether a body is what a server's authentication answers: not a JSON-RPC answer to the message (it names the message's `id`, so
 * the server read it past its authentication), and not the mesh's refusal of an envelope or a signature (`mesh.*`).
 */
function isOfAuthentication(text: string): boolean {
  if (text.trim() === "") return true;
  const body: unknown = JSON.parse(text);
  if (!isRecord(body)) return true;
  if ("jsonrpc" in body) return body.id === undefined || body.id === null;
  return !(typeof body.code === "string" && body.code.startsWith("mesh."));
}

/** Whether a `401` came from the server's authentication, before it read the message: the one refusal that proves nothing ran. */
async function isAuthenticationRefusal(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!/\bjson\b/i.test(response.headers.get("content-type") ?? "")) return true;
  const read = bytesWithin(response.clone(), MOST_REFUSAL_BYTES).then(
    (bytes) => bytes !== undefined && isOfAuthentication(new TextDecoder().decode(bytes)),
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

/**
 * The answer to `attempt`, made once more when the authentication refused it and the store has another value. `signal` is the
 * call's: once it aborts nothing more is sent. An error answer comes back without the secrets either request carried.
 */
export async function renewedOnce(
  attempt: () => Promise<AnsweredRequest>,
  signal?: AbortSignal,
): Promise<Response> {
  const first = carriedBy(await attempt());
  if (first.response.status !== HTTP_UNAUTHORIZED || first.sent.length === 0) return judged(first);
  const isAuthentication = await isAuthenticationRefusal(first.response, signal);
  const refusal = judged(first, { isSure: isAuthentication && !isBesideAnother(first) });
  if (!isAuthentication || !isRepeatable(first.init?.body)) return refusal;
  if (!(await secretsRenewed(first.sent, signal))) return refusal;
  // the refusal is not read: its connection is given back
  void refusal.body?.cancel().catch(() => undefined);
  const others = first.sent.map((one) => one.value);
  return judged(carriedBy(await attempt()), { others });
}
