import {
  A2AError as SdkA2AError,
  A2A_ERROR_CODE,
  isJsonRpcError,
  isRestError,
} from "@a2a-js/sdk/errors";
import { errorCausesOf } from "../../core/error-causes.js";
import { OutboundCallError } from "../../core/error-families/effect-errors.js";
import { A2AError } from "../../core/error-families/remote-errors.js";
import { withAnswerWatch } from "../../mesh/remote-answer-watch.js";
import { A2APeerKind, type A2ARemotePeer } from "./a2a-card.js";
import { A2AClientOperation } from "./a2a-client-errors.js";
import { A2ANetworkError, A2ANotSentError, HttpStatusError } from "./a2a-transport.js";

/**
 * What a failed A2A request says, read into codes (#809): never a remote text. One reading for
 * every binding — an HTTP+JSON error is given the JSON-RPC code of its kind — and one judgement of
 * each failure: whether a send certainly did nothing (`isDefiniteSendFailure`), and whether a wait
 * may try again (`isTransientWireError`).
 */

/** How deep a cause chain is read: a cycle, or a chain longer than this, ends there. */
export const MAX_CAUSES = 8;

/** The causes of `error`, itself first, at most `MAX_CAUSES`. */
function causesOf(error: unknown): readonly unknown[] {
  // Stryker disable next-line BooleanLiteral: equivalent: every consumer of causesOf checks instanceof on Error subclasses
  return [...errorCausesOf(error, { limit: MAX_CAUSES, includeNonErrors: true })];
}

/** The A2A code of each kind of error (spec §5.4), for an HTTP+JSON error that names its kind. */
const CODE_OF_KIND: Readonly<Record<string, number>> = {
  TaskNotFoundError: A2A_ERROR_CODE.TASK_NOT_FOUND,
  TaskNotCancelableError: A2A_ERROR_CODE.TASK_NOT_CANCELABLE,
  PushNotificationNotSupportedError: A2A_ERROR_CODE.PUSH_NOTIFICATION_NOT_SUPPORTED,
  UnsupportedOperationError: A2A_ERROR_CODE.UNSUPPORTED_OPERATION,
  ContentTypeNotSupportedError: A2A_ERROR_CODE.CONTENT_TYPE_NOT_SUPPORTED,
  InvalidAgentResponseError: A2A_ERROR_CODE.INVALID_AGENT_RESPONSE,
  ExtendedAgentCardNotConfiguredError: A2A_ERROR_CODE.EXTENDED_CARD_NOT_CONFIGURED,
  ExtensionSupportRequiredError: A2A_ERROR_CODE.EXTENSION_SUPPORT_REQUIRED,
  VersionNotSupportedError: A2A_ERROR_CODE.VERSION_NOT_SUPPORTED,
  RequestMalformedError: A2A_ERROR_CODE.INVALID_REQUEST,
};

/**
 * The A2A code one error carries: a JSON-RPC envelope's, an HTTP+JSON error's by its kind, or one
 * the client already read (`A2AError.Protocol`).
 */
function codeOfOne(error: unknown): number | undefined {
  if (error instanceof A2AError.Protocol) return error.rpcCode;
  if (isJsonRpcError(error)) return error.envelopeCode;
  return error instanceof SdkA2AError ? CODE_OF_KIND[error.name] : undefined;
}

/** The A2A code an error carries (the SDK's mapped error), anywhere in its causes. */
export function rpcCodeOf(error: unknown): number | undefined {
  return causesOf(error)
    .map(codeOfOne)
    .find((code) => code !== undefined);
}

/** The HTTP status an error carries (a status answer, an HTTP+JSON error), anywhere in its causes. */
function httpStatusOf(error: unknown): number | undefined {
  for (const cause of causesOf(error)) {
    if (cause instanceof HttpStatusError) return cause.httpStatus;
    if (isRestError(cause)) return cause.statusCode;
  }
  return undefined;
}

/** The client's own errors, passed on as they are wherever they are in the causes. */
const isOwn = (error: unknown): boolean =>
  error instanceof A2AError.CallerRejected ||
  error instanceof A2AError.Unavailable ||
  error instanceof A2ANetworkError ||
  error instanceof A2ANotSentError ||
  error instanceof A2AError.OriginRefused ||
  error instanceof A2AError.Protocol;

/** A request that certainly never left the client: what it needed first (a token, a signature) failed. */
export const notSentOf = (
  agent: string,
  operation: A2AClientOperation,
  cause: unknown,
): A2AError.Unavailable =>
  new A2AError.Unavailable({
    agent,
    operation,
    sent: false,
    message: `${agent} (${operation}): request was not sent`,
    cause,
  });

/**
 * The error a request that got no answer, or was never sent, leaves the client with: the transport's
 * own signals as `A2AError.Unavailable`, the rest as they are.
 */
function unavailableOf(
  own: unknown,
  agent: string,
  operation: A2AClientOperation,
  isNotExecuted: boolean,
): unknown {
  if (own instanceof A2ANotSentError) return notSentOf(agent, operation, own.cause ?? own);
  if (!(own instanceof A2ANetworkError)) return own;
  // no connection was made (DNS, a refused connection, TLS): nothing went out
  if (isNotExecuted) return notSentOf(agent, operation, own);
  return new A2AError.Unavailable({
    agent,
    operation,
    sent: true,
    message: `${agent} (${operation}): network failure`,
    cause: own.cause ?? own,
  });
}

/**
 * The error a failed SDK call is translated to: the abort's own reason when `signal` ended it (a
 * lease lost, a cancel — passed on as it is), the client's own errors as they are, any other as
 * `A2AError.Protocol` with its A2A code and HTTP status only — an answer the SDK could not read,
 * whose message may quote the answer, with neither. `isNotExecuted`: its answer proved that nothing
 * ran (`isNotExecutedAnswer`).
 */
export function wireErrorOf(
  error: unknown,
  agent: string,
  operation: A2AClientOperation,
  signal?: AbortSignal,
  isNotExecuted = false,
): unknown {
  if (signal?.aborted === true) return signal.reason;
  const own = causesOf(error).find(isOwn);
  if (own !== undefined) return unavailableOf(own, agent, operation, isNotExecuted);
  const rpcCode = rpcCodeOf(error);
  const httpStatus = httpStatusOf(error);
  const proof = isNotExecuted ? { isNotExecuted } : {};
  return new A2AError.Protocol({ agent, operation, rpcCode, httpStatus, ...proof });
}

/** A `SendMessage` made by `send`: what it fails with is translated, with what its answer proved. */
export const watchedSend = <T>(
  call: {
    readonly agent: string;
    readonly peer: Pick<A2ARemotePeer, "kind">;
    readonly signal: AbortSignal | undefined;
  },
  send: () => Promise<T>,
): Promise<T> =>
  withAnswerWatch(call.peer.kind === A2APeerKind.AGBoss, send, (error, isProven) =>
    wireErrorOf(error, call.agent, A2AClientOperation.SendMessage, call.signal, isProven),
  );

const HTTP_SERVER_ERRORS = 500;
/** Statuses a read may be tried again after: a timeout, a rate limit. */
const HTTP_TRY_AGAIN = new Set([408, 429]);

/** Whether a send failed because no connection to the agent could be made: nothing went out, and soon it may. */
export function isUnconnected(error: unknown): boolean {
  // after an earlier send of unknown outcome `sendOnce` says so, this failure its cause
  const failure = error instanceof OutboundCallError.Unreconciled ? error.cause : error;
  return (
    failure instanceof A2AError.Unavailable &&
    failure.sent === false &&
    failure.cause instanceof A2ANetworkError
  );
}

/**
 * Whether a failed send certainly did nothing on the agent's side (#657: `isDefiniteFailure`): it was
 * never sent (`A2AError.Unavailable` with `sent: false`), or its answer proves it (`isNotExecuted`,
 * decided by `isNotExecutedAnswer` alone). Anything else is of unknown outcome, the agent may have
 * acted: a network failure, a 5xx, a bare 4xx, a refused caller (`A2AError.CallerRejected`: a 401 or
 * a 403, whoever answered it, #1619), another code, an answer that could not be read, an abort.
 */
export const isDefiniteSendFailure = (error: unknown): boolean =>
  (error instanceof A2AError.Unavailable && error.sent === false) ||
  (error instanceof A2AError.Protocol && error.isNotExecuted === true);

/**
 * Whether a wait's read (`GetTask`, `SubscribeToTask`) that failed may be tried again: no answer, a
 * read never sent, a 5xx, a timeout or a rate limit, an internal error (`-32603`), an answer that could not be read.
 * A refused caller, an origin refused, any other code or 4xx is the agent's answer: it ends the wait.
 */
export function isTransientWireError(error: unknown): boolean {
  // a read never sent (a token refresh that failed) is safe to try again, as one with no answer
  if (error instanceof A2AError.Unavailable) return true;
  if (!(error instanceof A2AError.Protocol)) return false;
  if (error.rpcCode !== undefined) return error.rpcCode === A2A_ERROR_CODE.INTERNAL_ERROR;
  const status = error.httpStatus;
  return status === undefined || status >= HTTP_SERVER_ERRORS || HTTP_TRY_AGAIN.has(status);
}

/** Whether a subscribe's error says only that the task already ended (`-32004`, either binding). */
export const isEndedAtSubscribe = (error: unknown): boolean =>
  rpcCodeOf(error) === A2A_ERROR_CODE.UNSUPPORTED_OPERATION;
