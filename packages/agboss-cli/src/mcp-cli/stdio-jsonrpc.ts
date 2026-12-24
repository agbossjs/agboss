import { createInterface } from "node:readline";
import { field, isRecord } from "./record.js";

/**
 * JSON-RPC 2.0 over newline-delimited stdio (#1625, MCP's stdio transport), with no dependency: one message per
 * line in, one per line out. A request is handled as it comes and answered when it is done, so a long one holds up no
 * other; `notifications/cancelled` aborts the one it names, which is then not answered, as MCP asks. A notification (no
 * `id`) is never answered; a line that is no JSON is `-32700` and a message that is no request `-32600`, both with `id: null`.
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

/** What a handler is given: the method, its params and what cancels it; it returns the `result` (nothing for a notification). */
export type JsonRpcHandler = (
  method: string,
  params: unknown,
  signal: AbortSignal,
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

/** Why a request is not answered: the client took it back. */
class Cancelled extends Error {
  override name = "Cancelled";
}

/** The MCP notification that takes a request back. */
const CANCELLED = "notifications/cancelled";

/** The requests that are being handled, by id. */
class Running {
  private readonly requests = new Map<unknown, AbortController>();

  /** The response to one line, or `undefined` for a notification and for a request that was cancelled. */
  async respond(line: string, handle: JsonRpcHandler): Promise<Response | undefined> {
    const request = requestOf(line);
    if ("jsonrpc" in request) return request;
    const { id, method, params } = request;
    const controller = new AbortController();
    if (id === undefined) {
      if (method === CANCELLED) this.cancel(field(params, "requestId"));
      await handle(method, params, controller.signal).catch(() => undefined);
      return undefined;
    }
    if (this.requests.has(id))
      return errorResponse(
        id,
        INVALID_REQUEST,
        "invalid request: a request with this id is running",
      );
    this.requests.set(id, controller);
    const response = await handle(method, params, controller.signal).then(
      (result): Response => ({ jsonrpc: "2.0", id, result }),
      (error: unknown) => failureResponse(id, error),
    );
    this.requests.delete(id);
    return controller.signal.reason instanceof Cancelled ? undefined : response;
  }

  private cancel(id: unknown): void {
    this.requests.get(id)?.abort(new Cancelled("the client cancelled the request"));
  }

  /** Stops every request that is being handled; each is still answered. */
  stop(reason: Error): void {
    for (const controller of this.requests.values()) controller.abort(reason);
  }
}

/**
 * Reads `input` line by line until it ends and answers each message through `write` (one JSON line each).
 * Resolves when the input is closed and every request is answered: those still handled then have `graceMs` to end, and are
 * stopped after it, since a client that closes the input has gone, or waits for the server to go.
 */
export async function serveJsonRpc(options: {
  readonly input: NodeJS.ReadableStream;
  readonly write: (line: string) => unknown;
  readonly handle: JsonRpcHandler;
  /** What becomes of the requests when the input ends. */
  readonly atEnd?: { readonly graceMs: number; readonly reason: Error; readonly begin: () => void };
}): Promise<void> {
  const lines = createInterface({ input: options.input, crlfDelay: Infinity });
  const running = new Running();
  const answers = new Set<Promise<void>>();
  const answer = async (line: string): Promise<void> => {
    const response = await running.respond(line, options.handle);
    if (response !== undefined) options.write(`${JSON.stringify(response)}\n`);
  };
  for await (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    const one = answer(line).finally(() => answers.delete(one));
    answers.add(one);
  }
  const { atEnd } = options;
  atEnd?.begin();
  const stopping =
    atEnd === undefined
      ? undefined
      : setTimeout(() => {
          running.stop(atEnd.reason);
        }, atEnd.graceMs);
  await Promise.all(answers);
  clearTimeout(stopping);
}
