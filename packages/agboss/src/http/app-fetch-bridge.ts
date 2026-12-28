import { incomingOf } from "./app-fetch-request.js";
import { Sink, holdingWhile, sinkResponseOf } from "./app-fetch-sink.js";
import type { AppHttpHandler } from "./app-http-types.js";

const HEAD_END = Buffer.from("\r\n\r\n");
const NO_BODY = new Set([204, 205, 304]);
const SWITCHING_PROTOCOLS = 101;
const FIRST_FINAL = 200;
const LAST_STATUS = 599;
/** Headers of the message the response writes for a connection, not for a caller. */
const HOP_BY_HOP = new Set(["connection", "transfer-encoding", "keep-alive"]);

/** The status and headers of the head `HTTP/1.1 200 OK\r\nname: value…`. */
function headOf(text: string): { readonly status: number; readonly headers: Headers } {
  const [
    // Stryker disable next-line StringLiteral: split("\r\n") always returns at least one element
    statusLine = "",
    ...lines
  ] = text.split("\r\n");
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).toLowerCase();
    if (colon > 0 && !HOP_BY_HOP.has(name)) headers.append(name, line.slice(colon + 1).trim());
  }
  return { status: Number(/^HTTP\/1\.\d (\d{3})/u.exec(statusLine)?.[1] ?? 502), headers };
}

interface FinalHead {
  readonly head: ReturnType<typeof headOf>;
  readonly rest: Buffer;
}

/**
 * The final head at the front of `bytes`, and what follows it; `undefined` until it is whole. A `1xx` before it (early hints,
 * `100 Continue`) is the connection's news, which a `Response` cannot carry: skipped. `101` is final — no `1xx` follows it.
 */
function finalHeadOf(bytes: Buffer): FinalHead | undefined {
  let rest = bytes;
  for (;;) {
    const end = rest.indexOf(HEAD_END);
    if (end === -1) return undefined;
    const head = headOf(rest.subarray(0, end).toString("latin1"));
    rest = rest.subarray(end + HEAD_END.length);
    if (head.status >= FIRST_FINAL || head.status === SWITCHING_PROTOCOLS) return { head, rest };
  }
}

/** The bytes of a response until its final head is whole: then the head and what followed it. */
function headReader(): (chunk: Buffer) => FinalHead | undefined {
  let received = Buffer.alloc(0);
  return (chunk) => {
    received = Buffer.concat([received, chunk]);
    return finalHeadOf(received);
  };
}

/** The end of a body, unless the caller cancelled its stream first. */
function closeOf(body: ReadableStreamDefaultController<Uint8Array> | undefined): void {
  try {
    // Stryker disable next-line OptionalChaining: inside try/catch, throwing on undefined body is caught and swallowed identically
    body?.close();
  } catch {
    // the caller cancelled the stream first
  }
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

/** The `Response` of a final head, its body from `rest` on; an error when none can carry its status. */
function responseOf(
  request: Request,
  { head: { status, headers }, rest }: FinalHead,
  ...stream: [Parameters<typeof bodyStream>[1], Parameters<typeof bodyStream>[2]]
): Response | Error {
  if (status < FIRST_FINAL || status > LAST_STATUS)
    return new Error(`the listener answered ${String(status)}, which a Response cannot carry`);
  const hasBody = request.method !== "HEAD" && !NO_BODY.has(status);
  return new Response(hasBody ? bodyStream(rest, ...stream) : null, { status, headers });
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
 * once, with the `Response`, as soon as the head is complete, `refuse` when no `Response` can carry it; `cancel` is what the
 * caller's cancelling the stream does.
 */
function responseReader(
  request: Request,
  caller: {
    readonly answer: (response: Response) => void;
    readonly refuse: (error: Error) => void;
    readonly cancel: () => void;
  },
): ResponseReader {
  const headIn = headReader();
  let isCancelled = false;
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  const { release, hold } = holdingWhile(() => (body?.desiredSize ?? 1) <= 0);
  const stop = (): void => {
    // Stryker disable next-line BooleanLiteral: caller.cancel() synchronously destroys res and sink so no later write reaches read()
    isCancelled = true;
    caller.cancel();
  };
  const begin = (head: FinalHead): void => {
    const response = responseOf(request, head, { release, cancel: stop }, (controller) => {
      body = controller;
    });
    if (response instanceof Response) {
      caller.answer(response);
      return;
    }
    isCancelled = true;
    caller.refuse(response);
  };
  return {
    release,
    hold,
    read(chunk) {
      if (chunk.length === 0 || isCancelled) return; // a flush, or bytes of a response nobody reads any more
      if (body !== undefined) {
        body.enqueue(new Uint8Array(chunk));
        return;
      }
      const found = headIn(chunk);
      if (found !== undefined) begin(found);
    },
    end() {
      // Stryker disable next-line CallExpression: Node emits finish only after every write callback has already been called, so nothing is held
      release();
      closeOf(body);
    },
    fail() {
      // Stryker disable next-line CallExpression: res.once("close") already calls reader.release() immediately before reader.fail()
      release();
      body?.error(new Error("the response was destroyed"));
    },
  };
}

/**
 * Serves a fetch `Request` with a node `listener`: the request becomes an `IncomingMessage`, the listener writes a real
 * `ServerResponse` into a socket nobody holds, and the bytes it writes are read back as a `Response` — its head as soon as it
 * is written, its body as a stream (an SSE stream or an MCP session streams). A request the caller aborts destroys both;
 * one already aborted runs no listener.
 */
export function fetchedThrough(
  listener: AppHttpHandler["listener"],
  request: Request,
): Promise<Response> {
  if (request.signal.aborted) return Promise.reject(request.signal.reason as Error);
  return new Promise((resolve, reject) => {
    const reader = responseReader(request, {
      answer: resolve,
      refuse(error) {
        reject(error);
        res.destroy();
      },
      cancel: () => res.destroy(),
    });
    const sink = new Sink(reader.read, reader.hold);
    const { req, answered, over } = incomingOf(request, sink);
    const res = sinkResponseOf(req, sink);
    res.useChunkedEncodingByDefault = false;
    res.shouldKeepAlive = false;
    res.sendDate = false;
    res.assignSocket(sink);
    res.once("finish", reader.end);
    // node's server does this for the sockets it owns: a listener waiting on `drain` is told when the socket takes more. A relay: the
    // bridge writes nothing itself, and the sink takes a listener's string whole, as bytes (#1252)
    sink.on("drain", () => res.emit("drain"));
    res.once("finish", answered);
    res.once("close", () => {
      // Stryker disable next-line CallExpression: when unfinished reader.fail() also calls release(), and when finished no write is held
      reader.release();
      if (res.writableFinished) return; // answered: the listener may still be reading the body
      over();
      reader.fail();
      reject(new Error("the listener ended without a response"));
    });
    req.once("close", over);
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
