import { ServerResponse, type IncomingMessage } from "node:http";
import { Socket } from "node:net";

/**
 * A socket nobody connects: what a response writes is handed to `onBytes`, as the bytes of an HTTP message, and `hold` says
 * when the next write may be taken — it holds `done` while the caller has not read what is already waiting.
 */
export class Sink extends Socket {
  constructor(
    private readonly onBytes: (chunk: Buffer) => void,
    private readonly hold: (done: () => void) => void,
  ) {
    super();
  }
  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    done: (error?: Error | null) => void,
  ): void {
    this.onBytes(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    this.hold(done);
  }
  override _writev(
    chunks: readonly { readonly chunk: Buffer | string; readonly encoding: BufferEncoding }[],
    done: (error?: Error | null) => void,
  ): void {
    for (const { chunk, encoding } of chunks)
      this.onBytes(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    this.hold(done);
  }
}

/**
 * The response to `req` on `sink`. Node's server clears a response's "needs a drain" mark as it tells it of the socket's `drain`; no
 * server owns this socket, and the mark, once set, would stay: a stream piped into the response after a held write was
 * released would wait for a `drain` that never comes. So whether it needs one is what the socket says now. And it frames no
 * body: node writes chunks once a listener sets `Transfer-Encoding: chunked` (a proxy copying its upstream's headers), which are
 * a connection's, and the caller would read the frames as the body.
 */
export function sinkResponseOf(req: IncomingMessage, sink: Sink): ServerResponse {
  const res = new ServerResponse(req);
  Object.defineProperty(res, "writableNeedDrain", {
    get: () => !res.destroyed && !res.writableEnded && sink.writableNeedDrain,
  });
  Object.defineProperty(res, "chunkedEncoding", { get: () => false, set: () => undefined });
  return res;
}

/**
 * The listener's next write waits for the caller's next read while `isFull`: `hold` keeps the write's `done`, `release` hands
 * it back (the caller read, cancelled, or the response ended).
 */
export function holdingWhile(isFull: () => boolean): {
  readonly hold: (done: () => void) => void;
  readonly release: () => void;
} {
  let waiting: (() => void) | undefined;
  return {
    hold(done) {
      if (isFull()) waiting = done;
      else done();
    },
    release() {
      const done = waiting;
      waiting = undefined;
      done?.();
    },
  };
}
