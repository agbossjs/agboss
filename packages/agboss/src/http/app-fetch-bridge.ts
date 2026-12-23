import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { NodeHttpHandler } from "./app-http-types.js";

/** A socket nobody connects: what a response writes is handed to `onBytes`, as the bytes of an HTTP message. */
class Sink extends Socket {
  constructor(private readonly onBytes: (chunk: Buffer) => void) {
    super();
  }
  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    done: (error?: Error | null) => void,
  ): void {
    this.onBytes(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    done();
  }
  override _writev(
    chunks: readonly { readonly chunk: Buffer | string; readonly encoding: BufferEncoding }[],
    done: (error?: Error | null) => void,
  ): void {
    for (const { chunk, encoding } of chunks)
      this.onBytes(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    done();
  }
}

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

/** The request as a node one: its method, path, headers and body, which a listener reads as it does a socket's. */
function incomingOf(request: Request, socket: Socket): IncomingMessage {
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
  } else
    void (async () => {
      const reader = request.body?.getReader();
      for (let part = await reader?.read(); part?.done === false; part = await reader?.read())
        req.push(Buffer.from(part.value));
      req.complete = true;
      req.push(null);
    })().catch((error: unknown) => req.destroy(error instanceof Error ? error : new Error("body")));
  return req;
}

/**
 * The bytes a response writes, read back: the head until its blank line, then the body as a stream. `answer` is called
 * once, with the `Response`, as soon as the head is complete; `cancel` is what the caller's cancelling the stream does.
 */
function responseReader(
  request: Request,
  answer: (response: Response) => void,
  cancel: () => void,
): { readonly read: (chunk: Buffer) => void; readonly end: () => void; readonly fail: () => void } {
  let head = Buffer.alloc(0);
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  return {
    read(chunk) {
      if (chunk.length === 0) return; // a flush, not a part of the body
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
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
          if (rest.length > 0) controller.enqueue(new Uint8Array(rest));
        },
        cancel,
      });
      answer(new Response(stream, { status, headers }));
    },
    end() {
      try {
        body?.close();
      } catch {
        // the caller cancelled the stream first
      }
    },
    fail() {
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
    const sink = new Sink(reader.read);
    const req = incomingOf(request, sink);
    const res = new ServerResponse(req);
    res.useChunkedEncodingByDefault = false;
    res.shouldKeepAlive = false;
    res.sendDate = false;
    res.assignSocket(sink);
    res.once("finish", reader.end);
    res.once("close", () => {
      if (res.writableFinished) return;
      reader.fail();
      reject(new Error("the listener ended without a response"));
    });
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
