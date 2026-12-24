/**
 * The one place that says whether a remote's answer proves that nothing ran (#1619), for A2A and MCP
 * alike: an allowlist of the answers that are given before a request is read as a call. A status alone
 * is never a proof — a 401, a 403, a 409 or a gateway's page may come after the remote acted —, and
 * neither is an error under the request's own id: servers on the official SDKs answer `-32602` after the
 * work too (a result that fails its output schema, an executor that ends without publishing), and any
 * handler may throw a code. What is no proof is of unknown outcome: reconciled or left to a person,
 * never sent again as a call that failed. The one exception is `renewedOnce` (`cloud/renewed-request.ts`): a request whose rotated
 * secret an authentication refused goes once more, a call only to an AGBoss application, which knows the repeat by its key; the
 * first request stays unproven.
 */

/** The binding a request went out on: what its rejections look like. */
export type AnswerBinding = "a2a-json-rpc" | "a2a-rest" | "mcp";

/** One HTTP answer to a call, as the wire gave it. */
export interface RemoteAnswer {
  readonly binding: AnswerBinding;
  /** The peer is an AGBoss application: the caller declares it one (`target.application`), for A2A by `callPeerOf`. */
  readonly isAGBossPeer: boolean;
  readonly status: number;
  /** The answer is a stream of events: it began, so what it says may come after the work. */
  readonly isStream: boolean;
  /** The body's JSON; `undefined` when it has none (an HTML page, nothing). */
  readonly body: unknown;
  /** The JSON-RPC id of the request; `undefined` when it has none. */
  readonly requestId: unknown;
}

/** The statuses a rejection may have. No 401, 403, 408, 409, 425, 429, other 4xx or 5xx, whatever the body. */
const REFUSING_STATUSES = new Set([200, 400, 404, 405, 413, 415, 422]);

/** JSON-RPC 2.0's errors of a request that could not be read (`-32700`, `-32600`): under a null id only. */
const UNREAD_REQUEST = new Set<unknown>([-32700, -32600]);

/** What an AGBoss listener answers before it reads a request as a call, each code with its one status. */
const A2A_LISTENER = new Map<unknown, number>([["a2a.body-too-large", 413]]);
const MCP_LISTENER = new Map<unknown, number>([
  ["mcp.body-not-json", 400],
  ["mcp.session-not-found", 404],
  ["mcp.not-found", 404],
]);
const LISTENER_REFUSALS = {
  mcp: MCP_LISTENER,
  "a2a-json-rpc": A2A_LISTENER,
  "a2a-rest": A2A_LISTENER,
} as const;

type Fields = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Fields => typeof value === "object" && value !== null;

/** Whether a JSON-RPC body says that the server could not read the request, so it knows no id of it. */
function isUnreadRequest(body: Fields, requestId: unknown): boolean {
  const { jsonrpc, id, error } = body;
  if (requestId === undefined) return false; // a notification, or no JSON-RPC request
  if (jsonrpc !== "2.0" || id !== null || "result" in body) return false;
  return isRecord(error) && UNREAD_REQUEST.has(error.code);
}

/** Whether an answer proves that the remote carried nothing out: anything it does not recognise is no proof. */
export function isNotExecutedAnswer(answer: RemoteAnswer): boolean {
  const { binding, isAGBossPeer, status, isStream, body, requestId } = answer;
  if (isStream || !isRecord(body)) return false;
  if (isAGBossPeer && LISTENER_REFUSALS[binding].get(body.code) === status)
    return typeof body.error === "string";
  if (binding === "a2a-rest") return false; // HTTP+JSON has no answer of a request that was not read
  return REFUSING_STATUSES.has(status) && isUnreadRequest(body, requestId);
}
