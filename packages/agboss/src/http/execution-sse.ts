import type { IncomingMessage, ServerResponse } from "node:http";
import { Clock, lazyLoad } from "../infrastructure/clock.js";
import type { ExecutionStreamView } from "../infrastructure/execution-stream.repository.js";
import type { AnyTenantApp } from "../app/types.js";

/** What `writeExecutionSse` and `executionSseResponse` take beside the request (#1613). */
export interface ExecutionSseOptions {
  readonly tenantId?: string | undefined;
  readonly ownerId?: string | undefined;
  /** Defaults to `"client"`: a browser never sees the operator's topology unless the server says so. */
  readonly view?: ExecutionStreamView | undefined;
  /**
   * The cursor: else the request's `Last-Event-ID` header (a whole number, else `400`). It wins over the header, which an `EventSource`
   * sends when it reconnects to the same URL: pass a cursor of the URL only for a request that has no such header.
   */
  readonly afterSequence?: number | undefined;
}

const serving = () => lazyLoad(import("./execution-sse-serve.js"));

/**
 * An execution's stream (#1613) on a Node `http` response, as server-sent events: `id` the event's sequence, `event` its kind,
 * `data` the event as JSON, a `: keep-alive` comment when idle for 15 s and a reader that takes nothing for 60 s cut — both
 * on the application's `Clock`. `Last-Event-ID` (or `options.afterSequence`) resumes after that event. Refused before
 * the first byte: `404` an unknown execution, `403` another owner's, `400` a missing tenant or a bad cursor, `410` an erased
 * one (`{ "code": "execution.erased" }`); an erasure while it streams is an `event: error` frame and the socket closes.
 */
export async function writeExecutionSse(
  app: AnyTenantApp,
  rootExecutionId: string,
  req: IncomingMessage,
  res: ServerResponse,
  options: ExecutionSseOptions = {},
): Promise<void> {
  return (await serving()).writeExecutionSse(
    app,
    app.resolve(Clock),
    rootExecutionId,
    req,
    res,
    options,
  );
}

/** The same stream as a Fetch `Response` (`text/event-stream`), for runtimes that serve `Request` → `Response`; it ends when `request.signal` aborts. */
export async function executionSseResponse(
  app: AnyTenantApp,
  rootExecutionId: string,
  request: Request,
  options: ExecutionSseOptions = {},
): Promise<Response> {
  return (await serving()).executionSseResponse(
    app,
    app.resolve(Clock),
    rootExecutionId,
    request,
    options,
  );
}
