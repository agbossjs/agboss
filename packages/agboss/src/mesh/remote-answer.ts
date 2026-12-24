/**
 * The one place that says whether a remote's answer proves that nothing ran (#1619), for A2A and MCP
 * alike: an allowlist of the rejections the protocols define for a request that is not carried out. A
 * status alone is never a proof — a 401, a 403, a 409 or a gateway's page may come after the remote
 * acted —, and what is no proof is of unknown outcome: reconciled or left to a person, never sent
 * again as a call that failed.
 */

/** The binding a request went out on: what its rejections look like. */
export type AnswerBinding = "a2a-json-rpc" | "a2a-rest" | "mcp";

/** One HTTP answer to a call, as the wire gave it. */
export interface RemoteAnswer {
  readonly binding: AnswerBinding;
  readonly status: number;
  /** The answer is a stream of events: it began, so what it says may come after the work. */
  readonly isStream: boolean;
  /** The body's JSON; `undefined` when it has none (an HTML page, nothing). */
  readonly body: unknown;
  /** The JSON-RPC id of the request; `undefined` when it has none. */
  readonly requestId: unknown;
}

const HTTP_OK = 200;

/** The statuses a rejection may have. No 401, 403, 408, 409, 425, 429, other 4xx or 5xx, whatever the body. */
const REFUSING_STATUSES = new Set([400, 404, 405, 413, 415, 422]);

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;

/** JSON-RPC 2.0's own errors of a request that is not run: not parsed, invalid, no such method, bad parameters. */
const JSON_RPC_REFUSALS = [PARSE_ERROR, INVALID_REQUEST, -32601, -32602];

/** The errors a request that could not be read is answered with, under a null id. */
const UNREAD_REQUEST = new Set<unknown>([PARSE_ERROR, INVALID_REQUEST]);

/** A2A adds an operation and a content type the agent does not take. */
const REFUSING_CODES = {
  mcp: new Set<unknown>(JSON_RPC_REFUSALS),
  "a2a-json-rpc": new Set<unknown>([...JSON_RPC_REFUSALS, -32004, -32005]),
} as const;

/** The same refusals over A2A's HTTP+JSON binding: the reason of an `ErrorInfo` of the protocol's domain. */
const REFUSING_REASONS = new Set<unknown>([
  "INVALID_PARAMS",
  "UNSUPPORTED_OPERATION",
  "CONTENT_TYPE_NOT_SUPPORTED",
]);
const ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo";
const A2A_DOMAIN = "a2a-protocol.org";

/** What an AGBoss listener answers before it reads a request as a call, each code with its one status. */
const LISTENER_REFUSALS = new Map<unknown, number>([
  ["a2a.body-too-large", 413],
  ["mcp.body-not-json", 400],
  ["mcp.session-not-found", 404],
  ["mcp.not-found", 404],
]);

type Fields = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Fields => typeof value === "object" && value !== null;

/** Whether a JSON-RPC body answers this very request with an error of `codes`. */
function isRpcRefusal(body: Fields, requestId: unknown, codes: ReadonlySet<unknown>): boolean {
  const { jsonrpc, id, error } = body;
  if (jsonrpc !== "2.0" || "result" in body || !isRecord(error) || !codes.has(error.code))
    return false;
  if (requestId === undefined) return false; // a notification, or no JSON-RPC request
  return id === requestId || (id === null && UNREAD_REQUEST.has(error.code));
}

/** Whether an HTTP+JSON error body names a refusal of the A2A protocol itself. */
function isRestRefusal(body: Fields): boolean {
  const details: unknown = isRecord(body.error) ? body.error.details : undefined;
  return (
    Array.isArray(details) &&
    details.some(
      (detail: unknown) =>
        isRecord(detail) &&
        detail["@type"] === ERROR_INFO &&
        detail.domain === A2A_DOMAIN &&
        REFUSING_REASONS.has(detail.reason),
    )
  );
}

/** Whether an answer proves that the remote carried nothing out: anything it does not recognise is no proof. */
export function isNotExecutedAnswer(answer: RemoteAnswer): boolean {
  const { binding, status, isStream, body, requestId } = answer;
  if (isStream || !isRecord(body)) return false;
  const isRefusing = REFUSING_STATUSES.has(status);
  if (LISTENER_REFUSALS.get(body.code) === status) return typeof body.error === "string";
  if (binding === "a2a-rest") return isRefusing && isRestRefusal(body);
  return (
    (isRefusing || status === HTTP_OK) && isRpcRefusal(body, requestId, REFUSING_CODES[binding])
  );
}
