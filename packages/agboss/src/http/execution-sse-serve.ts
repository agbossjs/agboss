import type { IncomingMessage, ServerResponse } from "node:http";
import type { Clock } from "../infrastructure/clock.js";
import type { SseApp } from "./execution-sse-frames.js";
import { writeSse } from "../a2a/server/a2a-sse-write.js";
import type { ExecutionSseOptions } from "./execution-sse.js";
import {
  cursorOf,
  eventsOf,
  framesOf,
  openedSse,
  refusalOf,
  sseHeaders,
  type OpenedSse,
  type SseRefusal,
} from "./execution-sse-frames.js";

/** The stream a request opens, or the refusal it gets (a refusal is never thrown: it is the response). */
async function opened(
  app: SseApp,
  clock: Clock,
  rootExecutionId: string,
  header: string | undefined,
  options: ExecutionSseOptions,
  signal: AbortSignal,
): Promise<OpenedSse> {
  const cursor = cursorOf(options, header);
  if (typeof cursor === "object") return { refusal: cursor };
  try {
    return await openedSse(
      eventsOf(app, rootExecutionId, options, { afterSequence: cursor, signal }),
      clock,
    );
  } catch (error) {
    // a call that threw at once (a tenant the application needs) is a refusal as well
    const refusal = refusalOf(error);
    if (refusal === undefined) throw error;
    return { refusal };
  }
}

const lastEventId = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

function refuse(res: ServerResponse, { status, body }: SseRefusal): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

/** `writeExecutionSse` (#1613): see `./execution-sse.ts`. */
export async function writeExecutionSse(
  app: SseApp,
  clock: Clock,
  rootExecutionId: string,
  req: IncomingMessage,
  res: ServerResponse,
  options: ExecutionSseOptions,
): Promise<void> {
  const stop = new AbortController();
  const leave = (): void => {
    stop.abort();
  };
  res.once("close", leave);
  try {
    const stream = await opened(
      app,
      clock,
      rootExecutionId,
      lastEventId(req.headers["last-event-id"]),
      options,
      stop.signal,
    );
    if ("refusal" in stream) {
      refuse(res, stream.refusal);
      return;
    }
    res.writeHead(200, sseHeaders());
    for await (const frame of framesOf(stream, clock)) {
      // a reader that is gone or takes nothing for the drain timeout is cut: the loop ends, the watch closes
      if (!(await writeSse(res, frame, clock))) break;
    }
    res.end();
  } finally {
    res.off("close", leave);
    stop.abort();
  }
}

/** `executionSseResponse` (#1613): see `./execution-sse.ts`. */
export async function executionSseResponse(
  app: SseApp,
  clock: Clock,
  rootExecutionId: string,
  request: Request,
  options: ExecutionSseOptions,
): Promise<Response> {
  const stream = await opened(
    app,
    clock,
    rootExecutionId,
    request.headers.get("last-event-id") ?? undefined,
    options,
    request.signal,
  );
  if ("refusal" in stream)
    return new Response(stream.refusal.body, {
      status: stream.refusal.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  const frames = framesOf(stream, clock);
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      // pulled as the reader takes: a reader that takes nothing holds no frames in memory
      pull: async (controller) => {
        const next = await frames.next();
        if (next.done === true) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      },
      cancel: async () => {
        await frames.return(undefined);
      },
    }),
    { status: 200, headers: sseHeaders() },
  );
}
