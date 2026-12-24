import type { IncomingMessage, ServerResponse } from "node:http";
import { formatSSEErrorEvent, formatSSEEvent, SSE_HEADERS } from "@a2a-js/sdk";
import { A2AError } from "@a2a-js/sdk/errors";
import { JsonRpcTransportHandler } from "@a2a-js/sdk/server";
import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { Bytes } from "../../units/index.js";
import { writeRejection } from "../a2a-caller-gate.js";
import type { ServedAgentCard } from "./a2a-card.js";
import { cutAfterDrain, RETRY_FRAME } from "../../http/stream-drain.js";
import { nextWithKeepAlive, writeSse } from "./a2a-sse-write.js";
import { A2AInternalError } from "./a2a-wire-errors.js";

/**
 * The binding's reads and writes on `node:http` (#808): a body read up to its limit, one JSON
 * answer, server-sent events, the card with its entity tag.
 */

const HTTP_OK = 200;
const HTTP_NOT_MODIFIED = 304;
const HTTP_PAYLOAD_TOO_LARGE = 413;

/** Headers an answer carries besides its own (the activated extensions). */
export type AnswerHeaders = Readonly<Record<string, string>>;

export function sendJson(res: ServerResponse, body: unknown, headers: AnswerHeaders = {}): void {
  res
    .writeHead(HTTP_OK, { "content-type": "application/json", ...headers })
    .end(JSON.stringify(body));
}

/** Where the binding says what it could not answer as it should: by an error's class only. */
export type BindingLog = Pick<FrameworkLog, "error">;

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

/**
 * A JSON-RPC error answer of `error`, by the SDK's mapping — an A2A error as it is (fixed texts);
 * anything else (a serialization in the SDK, a broken stream) logged by its class and answered
 * `-32603` "the request failed", never with its own text.
 */
export function errorAnswerOf(id: unknown, error: unknown, log: BindingLog): unknown {
  if (!(error instanceof A2AError))
    log.error("a2a.answer-failed", `an A2A answer failed: ${nameOf(error)}`);
  const sent = error instanceof A2AError ? error : new A2AInternalError();
  return { jsonrpc: "2.0", id: id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(sent) };
}

const FIXED_INTERNAL_TEXT = new A2AInternalError().message;

/**
 * The transport's answer, its internal error's text made the fixed one: the SDK's own mapping sends
 * an error's message for what it threw itself (its serialization of a result).
 */
export function wireSafeAnswer(answer: unknown, log: BindingLog): unknown {
  const error: unknown =
    typeof answer === "object" && answer !== null ? Reflect.get(answer, "error") : undefined;
  if (typeof error !== "object" || error === null) return answer;
  const code: unknown = Reflect.get(error, "code");
  const message: unknown = Reflect.get(error, "message");
  if (code !== INTERNAL_ERROR || message === FIXED_INTERNAL_TEXT) return answer;
  log.error("a2a.answer-failed", "an A2A answer failed in the transport");
  return { ...(answer as object), error: { code: INTERNAL_ERROR, message: FIXED_INTERNAL_TEXT } };
}

/** JSON-RPC's internal error. */
const INTERNAL_ERROR = -32603;

/** The body, or `undefined` once it is over `max` (then answered `413`, the rest discarded). */
export function bodyWithin(
  req: IncomingMessage,
  res: ServerResponse,
  max: Bytes,
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= max) {
        chunks.push(chunk);
        return;
      }
      req.off("data", onData);
      req.resume(); // the rest discarded
      const error = "the request body is too large";
      writeRejection(res, HTTP_PAYLOAD_TOO_LARGE, { code: "a2a.body-too-large", error });
      resolve(undefined);
    };
    req.on("data", onData);
    req.once("end", () => {
      if (size <= max) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    // the caller hung up before its body ended: nothing to answer
    req.once("close", () => {
      if (!req.complete) resolve(undefined);
    });
    req.once("error", reject);
  });
}

/** What a stream's answer is written with. */
interface EventsAnswer {
  readonly id: unknown;
  readonly log: BindingLog;
  readonly clock: Clock;
  /** Aborts when the instance stops serving its streams (#1617). */
  readonly drain: AbortSignal;
}

/**
 * Writes each event until the stream ends or the connection is gone; an error as an error event. When the instance stops it is
 * ended with a retry hint, before its next event is waited for any longer: the client knows the task and subscribes to it again.
 */
async function writeEvents(
  res: ServerResponse,
  iterator: AsyncIterator<unknown>,
  first: IteratorResult<unknown>,
  answer: EventsAnswer,
): Promise<void> {
  try {
    let next: IteratorResult<unknown> | undefined = first;
    while (next !== undefined && next.done !== true) {
      if (!(await writeSse(res, formatSSEEvent(next.value), answer.clock))) break;
      next = await nextWithKeepAlive(res, iterator.next(), answer.clock, answer.drain);
    }
    if (next === undefined && answer.drain.aborted && !res.destroyed)
      res.end(Buffer.from(RETRY_FRAME));
  } catch (error) {
    const event = errorAnswerOf(answer.id, error, answer.log);
    if (!res.writableEnded && !res.destroyed) res.write(Buffer.from(formatSSEErrorEvent(event))); // bytes, as every SSE write (#1232)
  }
}

/** Server-sent events: the first one decides — an error before it is one JSON answer. */
export async function sendEvents(
  res: ServerResponse,
  events: AsyncIterable<unknown>,
  answer: EventsAnswer & { readonly headers: AnswerHeaders },
): Promise<void> {
  const { headers } = answer;
  const iterator = events[Symbol.asyncIterator]();
  let first: IteratorResult<unknown>;
  try {
    first = await iterator.next();
  } catch (error) {
    sendJson(res, errorAnswerOf(answer.id, error, answer.log), headers);
    return;
  }
  res.writeHead(HTTP_OK, { ...SSE_HEADERS, ...headers });
  const release = cutAfterDrain(answer.drain, answer.clock, res);
  try {
    await writeEvents(res, iterator, first, answer);
  } finally {
    release();
    // it returns only once the read it is in has ended: a drain does not wait for a store that answers late
    const returned = iterator.return?.();
    if (answer.drain.aborted) returned?.catch(() => undefined);
    else await returned;
    if (!res.writableEnded) res.end();
  }
}

/** Serves the card, with its entity tag (`304` for the same one) and when it was made (#811). */
export function sendCard(req: IncomingMessage, res: ServerResponse, card: ServedAgentCard): void {
  const headers = {
    etag: card.etag,
    "last-modified": card.lastModified,
    "cache-control": "max-age=300",
  };
  if (req.headers["if-none-match"] === card.etag) {
    res.writeHead(HTTP_NOT_MODIFIED, headers).end();
    return;
  }
  res.writeHead(HTTP_OK, { "content-type": "application/json", ...headers }).end(card.json);
}
