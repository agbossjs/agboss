import { createInterface } from "node:readline";
import { isRecord } from "./record.js";

/**
 * JSON-RPC 2.0 over newline-delimited stdio (#1625, MCP's stdio transport), with no dependency: one message per
 * line in, one per line out. The requests are handled one at a time, in order (a tool call patches the process's
 * stdout for its duration, so two never overlap); a notification (no `id`) is never answered; a line that is no
 * JSON is `-32700` and a message that is no request `-32600`, both with `id: null`.
 */

export type JsonRpcId = string | number | null;

/** A JSON-RPC error: what a handler throws to answer a request with an `error`. */
export class JsonRpcError extends Error {
  override name = "JsonRpcError";
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

/** What a handler is given: the method and its params; it returns the `result` (nothing for a notification). */
export type JsonRpcHandler = (
  method: string,
  params: unknown,
  isNotification: boolean,
) => Promise<unknown>;

interface Response {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

const errorResponse = (id: JsonRpcId, code: number, message: string, data?: unknown): Response => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, data },
});

/**
 * A string or a finite number is an id; a number too large for a double (`1e400`) parses as Infinity and is none.
 * `Number.isFinite` is true of finite numbers only (never of a numeric string).
 */
const isId = (value: unknown): value is string | number =>
  typeof value === "string" || Number.isFinite(value);

/** The request a line says: its id (`undefined` for a notification), method and params; or the error response it is. */
function requestOf(
  line: string,
):
  | { readonly id: JsonRpcId | undefined; readonly method: string; readonly params: unknown }
  | Response {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return errorResponse(null, PARSE_ERROR, "parse error: the line is not JSON");
  }
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
    return errorResponse(null, INVALID_REQUEST, "invalid request: not a JSON-RPC 2.0 request");
  if (!("id" in message)) return { id: undefined, method: message.method, params: message.params };
  if (!isId(message.id))
    return errorResponse(null, INVALID_REQUEST, "invalid request: id is a string or a number");
  return { id: message.id, method: message.method, params: message.params };
}

/** The error response for what a handler threw. */
function failureResponse(id: JsonRpcId, error: unknown): Response {
  if (error instanceof JsonRpcError)
    return errorResponse(id, error.code, error.message, error.data);
  return errorResponse(
    id,
    INTERNAL_ERROR,
    error instanceof Error ? error.message : "internal error",
  );
}

/** The response to one line, or `undefined` for a notification. */
async function respond(line: string, handle: JsonRpcHandler): Promise<Response | undefined> {
  const request = requestOf(line);
  if ("jsonrpc" in request) return request;
  const { id, method, params } = request;
  try {
    const result = await handle(method, params, id === undefined);
    return id === undefined ? undefined : { jsonrpc: "2.0", id, result };
  } catch (error) {
    return id === undefined ? undefined : failureResponse(id, error);
  }
}

/**
 * Reads `input` line by line until it ends and answers each message through `write` (one JSON line each).
 * Resolves when the input is closed and every request is answered.
 */
export async function serveJsonRpc(options: {
  readonly input: NodeJS.ReadableStream;
  readonly write: (line: string) => unknown;
  readonly handle: JsonRpcHandler;
}): Promise<void> {
  const lines = createInterface({ input: options.input, crlfDelay: Infinity });
  for await (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    const response = await respond(line, options.handle);
    if (response !== undefined) options.write(`${JSON.stringify(response)}\n`);
  }
}
