import { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { Sink, holdingWhile, sinkResponseOf } from "./app-fetch-sink.js";
import type { NodeHttpHandler } from "./app-http-types.js";

const HEAD_END = Buffer.from("\r\n\r\n");
const NO_BODY = new Set([101, 204, 205, 304]);
/** Headers of the message the response writes for a connection, not for a caller. */
const HOP_BY_HOP = new Set(["connection", "transfer-encoding", "keep-alive"]);

/** The status and headers of the head `HTTP/1.1 200 OK\r\nname: value…`. */
function headOf(text: string): { readonly status: number; readonly headers: Headers } {
  const [statusLine = "", ...lines] = text.split("\r\n");
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).toLowerCase();
    if (colon > 0 && !HOP_BY_HOP.has(name)) headers.append(name, line.slice(colon + 1).trim());
  }
  return { status: Number(/^HTTP\/1\.\d (\d{3})/u.exec(statusLine)?.[1] ?? 502), headers };
}

/**
 * The request as a node one: its method, path, headers and body, which a listener reads as it does a socket's. The body is
 * pulled from the `Request` as the listener reads it (one `read()` for each `_read`, none while the stream holds enough),
 * and `cancelBody` lets go of what was not read.
 */
function incomingOf(
  request: Request,
  socket: Socket,
): { readonly req: IncomingMessage; readonly cancelBody: () => void } {
  const url = new URL(request.url);
  const req = new IncomingMessage(socket);
  req.method = request.method;
  req.url = `${url.pathname}${url.search}`;
  // a request that came over a socket names its host; a fetch `Request` carries it only in its URL
  req.headers = { host: url.host, ...Object.fromEntries(request.headers) };
  req.rawHeaders = Object.entries(req.headers).flatMap(([name, value]) => [name, String(value)]);
  if (request.body === null) {
    req.complete = true; // read to its end: the message is not an aborted one when its stream is destroyed
    req.push(null);
    return { req, cancelBody: () => undefined };
  }
  const reader = request.body.getReader();
  let isPulling = false;
  // one `read()` for each `_read`; after a part that the stream took, the next, until `push` says it holds enough
  const pull = (): void => {
    if (isPulling) return;
    isPulling = true;
    reader.read().then(
      (part) => {
        isPulling = false;
        if (part.done) {
          req.complete = true;
          req.push(null);
        } else if (req.push(Buffer.from(part.value))) pull();
      },
      (error: unknown) => req.destroy(error instanceof Error ? error : new Error("body")),
    );
  };
  req._read = pull;
  return {
    req,
    cancelBody: () => {
      reader.cancel().catch(() => undefined);
    },
  };
}

/** What the listener may write before the caller reads: a part of it, so that a small answer never waits for a reader. */
const BODY_QUEUE_BYTES = 65_536;

/** The body of a response as a stream: `rest` first, `release` at each pull — the caller is reading again — and on cancel. */
function bodyStream(
  rest: Buffer,
  hooks: { readonly release: () => void; readonly cancel: () => void },
  opened: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        opened(controller);
        if (rest.length > 0) controller.enqueue(new Uint8Array(rest));
      },
      pull: hooks.release,
      cancel() {
        // destroy first: what is released then finds a response that is gone and writes nothing more
        hooks.cancel();
        hooks.release();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: BODY_QUEUE_BYTES }),
  );
}

/** What a response's socket is wired to: its bytes, the held write and its release, and the two ends of the response. */
interface ResponseReader {
  readonly read: (chunk: Buffer) => void;
  readonly hold: (done: () => void) => void;
  readonly release: () => void;
  readonly end: () => void;
  readonly fail: () => void;
}

/**
 * The bytes a response writes, read back: the head until its blank line, then the body as a stream. `answer` is called
 * once, with the `Response`, as soon as the head is complete; `cancel` is what the caller's cancelling the stream does.
 */
function responseReader(
  request: Request,
  answer: (response: Response) => void,
  cancel: () => void,
): ResponseReader {
  let head = Buffer.alloc(0);
  let isCancelled = false;
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  const { release, hold } = holdingWhile(() => (body?.desiredSize ?? 1) <= 0);
  return {
    release,
    hold,
    read(chunk) {
      if (chunk.length === 0 || isCancelled) return; // a flush, or bytes of a response nobody reads any more
      if (body !== undefined) {
        body.enqueue(new Uint8Array(chunk));
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf(HEAD_END);
      if (end === -1) return;
      const { status, headers } = headOf(head.subarray(0, end).toString("latin1"));
      const rest = head.subarray(end + HEAD_END.length);
      if (request.method === "HEAD" || NO_BODY.has(status)) {
        answer(new Response(null, { status, headers }));
        return;
      }
      const stop = (): void => {
        isCancelled = true;
        cancel();
      };
      const stream = bodyStream(rest, { release, cancel: stop }, (controller) => {
        body = controller;
      });
      answer(new Response(stream, { status, headers }));
    },
    end() {
      release();
      try {
        body?.close();
      } catch {
        // the caller cancelled the stream first
      }
    },
    fail() {
      release();
      body?.error(new Error("the response was destroyed"));
    },
  };
}

/**
 * Serves a fetch `Request` with a node `listener`: the request becomes an `IncomingMessage`, the listener writes a real
 * `ServerResponse` into a socket nobody holds, and the bytes it writes are read back as a `Response` — its head as soon as it
 * is written, its body as a stream (an SSE stream or an MCP session streams). A request the caller aborts destroys both.
 */
export function fetchedThrough(listener: NodeHttpHandler, request: Request): Promise<Response> {
  return new Promise((resolve, reject) => {
    const reader = responseReader(request, resolve, () => {
      res.destroy();
    });
    const sink = new Sink(reader.read, reader.hold);
    const { req, cancelBody } = incomingOf(request, sink);
    const res = sinkResponseOf(req, sink);
    res.useChunkedEncodingByDefault = false;
    res.shouldKeepAlive = false;
    res.sendDate = false;
    res.assignSocket(sink);
    res.once("finish", reader.end);
    // node's server does this for the sockets it owns: a listener waiting on `drain` is told when the socket takes more. A relay: the
    // bridge writes nothing itself, and the sink takes a listener's string whole, as bytes (#1252)
    sink.on("drain", () => res.emit("drain"));
    res.once("finish", cancelBody);
    res.once("close", () => {
      cancelBody();
      reader.release();
      if (res.writableFinished) return;
      reader.fail();
      reject(new Error("the listener ended without a response"));
    });
    req.once("close", cancelBody);
    request.signal.addEventListener("abort", () => {
      req.destroy();
      res.destroy();
    });
    try {
      listener(req, res);
    } catch (error) {
      reject(error instanceof Error ? error : new Error("the listener threw"));
    }
  });
}
