import { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

/** A fetch `Request` as a node one, and the two ways its body is let go of. */
export interface BridgedRequest {
  readonly req: IncomingMessage;
  /** The answer is written: a body nobody reads is let go of; one the listener is reading goes on to its end. */
  readonly answered: () => void;
  /** The exchange is over: the body is let go of, and a listener still reading it is told that it is aborted. */
  readonly over: () => void;
}

const nothing = (): void => undefined;

/** Whether the listener is taking the body now: a `data` listener, a pipe, or an iteration. */
const isBeingRead = (req: IncomingMessage): boolean =>
  req.readableFlowing === true || req.listenerCount("readable") > 0;

const letGo = (): Error => new Error("the request body was let go of: the exchange is over");

/** The body of `body` as `req`'s: one `read()` for each `_read`, none while the stream holds enough. */
function pulling(req: IncomingMessage, body: ReadableStream<Uint8Array>): BridgedRequest {
  const reader = body.getReader();
  let isPulling = false;
  let isLetGo = false;
  // one `read()` for each `_read`; after a part that the stream took, the next, until `push` says it holds enough
  const pull = (): void => {
    if (isPulling) return;
    if (isLetGo) {
      req.destroy(letGo());
      return;
    }
    isPulling = true;
    reader.read().then(
      (part) => {
        isPulling = false;
        // a read that a cancel ended says `done` as one at the end does: the body is not whole
        if (isLetGo) req.destroy(letGo());
        else if (part.done) {
          req.complete = true;
          req.push(null);
        } else if (req.push(Buffer.from(part.value))) pull();
      },
      (error: unknown) => req.destroy(error instanceof Error ? error : new Error("body")),
    );
  };
  req._read = pull;
  const over = (): void => {
    if (req.complete) return;
    isLetGo = true;
    reader.cancel().catch(nothing);
  };
  return {
    req,
    over,
    answered: () => {
      if (!isBeingRead(req)) over();
    },
  };
}

/**
 * The request as a node one: its method, path, headers and body, which a listener reads as it does a socket's. The body is
 * pulled from the `Request` as the listener reads it, also after the listener answered.
 */
export function incomingOf(request: Request, socket: Socket): BridgedRequest {
  const url = new URL(request.url);
  const req = new IncomingMessage(socket);
  req.method = request.method;
  req.url = `${url.pathname}${url.search}`;
  // a request that came over a socket names its host; a fetch `Request` carries it only in its URL
  req.headers = { host: url.host, ...Object.fromEntries(request.headers) };
  req.rawHeaders = Object.entries(req.headers).flatMap(([name, value]) => [name, String(value)]);
  if (request.body !== null) return pulling(req, request.body);
  req.complete = true; // read to its end: the message is not an aborted one when its stream is destroyed
  req.push(null);
  return { req, answered: nothing, over: nothing };
}
