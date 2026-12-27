import { ValidationError } from "../core/error-families/effect-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import type { SequencedExecutionEvent } from "../infrastructure/execution-stream.repository.js";
import { seconds } from "../units/index.js";
import { awaitedStep, KEEP_ALIVE_COMMENT } from "../a2a/server/a2a-sse-write.js";
import type { AnyTenantApp } from "../app/types.js";
import { RETRY_FRAME } from "./stream-drain.js";

/** What a stream is served from: an app's `watchExecution`. */
export type SseApp = Pick<AnyTenantApp, "watchExecution">;
import type { ExecutionSseOptions } from "./execution-sse.js";

/**
 * The wire of an execution's stream (#1613), as the Node and the Fetch helpers share it: the frames, the cursor a client
 * resumes from and what a refusal before the first frame says. Every wait is on the application's `Clock`.
 */

/** How long a stream may take to be refused (an unknown or an erased tree) before its `200` goes out and a refusal is a frame. */
export const SSE_OPEN_GRACE = seconds(1);

/** The headers of a stream that opened. */
export const sseHeaders = (): Readonly<Record<string, string>> => ({
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
});

/** One event as a frame: the cursor a client resumes from, what kind it is, and the event. */
export const frameOf = (event: SequencedExecutionEvent): string =>
  `id: ${String(event.sequence)}\nevent: ${event.event.kind}\ndata: ${JSON.stringify(event)}\n\n`;

/** An error that ends a started stream, as a frame: its code, never its message. */
export const errorFrameOf = (error: unknown): string =>
  `event: error\ndata: ${JSON.stringify({ code: codeOf(error) })}\n\n`;

const codeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : "execution.stream-failed";

/** What a refusal before the stream is: a status and a body of its code. */
export interface SseRefusal {
  readonly status: number;
  readonly body: string;
}

/** The refusal an error is, or `undefined` for an error that is none of the stream's (a bug is not a status). */
export function refusalOf(error: unknown): SseRefusal | undefined {
  const refusal = (status: number, code: string): SseRefusal => ({
    status,
    body: JSON.stringify({ code }),
  });
  if (error instanceof ExecutionError.UnknownExecution) return refusal(404, error.code);
  if (error instanceof ExecutionError.ThreadOwnerMismatch) return refusal(403, error.code);
  if (error instanceof ExecutionError.Erased) return refusal(410, "execution.erased");
  if (
    error instanceof ValidationError.TenantRequired ||
    error instanceof ValidationError.DtoInvalid
  )
    return refusal(400, error.code);
  return undefined;
}

/** The cursor of a request: `afterSequence`, else the `Last-Event-ID` header — a whole number, else `undefined` for none or a refusal. */
export function cursorOf(
  options: ExecutionSseOptions,
  header: string | undefined,
): number | SseRefusal | undefined {
  if (options.afterSequence !== undefined) return options.afterSequence;
  if (header === undefined || header === "") return undefined;
  return /^\d{1,15}$/u.test(header)
    ? Number(header)
    : { status: 400, body: JSON.stringify({ code: "validation.dto-invalid" }) };
}

/** The stream of a tree for a wire: the view defaults to the client's, the cursor is the request's. */
export function eventsOf(
  app: SseApp,
  rootExecutionId: string,
  options: ExecutionSseOptions,
  cursor: { readonly afterSequence: number | undefined; readonly signal: AbortSignal },
): AsyncIterator<SequencedExecutionEvent> {
  const events = app.watchExecution(rootExecutionId, {
    ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    ...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
    ...(cursor.afterSequence === undefined ? {} : { afterSequence: cursor.afterSequence }),
    view: options.view ?? "client",
    signal: cursor.signal,
  });
  return events[Symbol.asyncIterator]();
}

/** What opening a stream gave: a refusal, or the iterator with the first read it already started. */
export type OpenedSse =
  | { readonly refusal: SseRefusal }
  | {
      readonly events: AsyncIterator<SequencedExecutionEvent>;
      readonly first: Promise<IteratorResult<SequencedExecutionEvent>>;
    };

/**
 * Starts the stream and waits `SSE_OPEN_GRACE` (on the `Clock`) for a refusal: an unknown, another owner's or an
 * erased tree is refused by the first read, in milliseconds; a stream that is only waiting for its first event is open.
 */
export async function openedSse(
  events: AsyncIterator<SequencedExecutionEvent>,
  clock: Clock,
): Promise<OpenedSse> {
  const first = events.next();
  // `undefined`: the stream is open (it read, or it only waits); an object: the first read failed
  const settled = first.then(
    () => undefined,
    (error: unknown) => ({ error }),
  );
  const stop = new AbortController();
  const waited = clock.sleep(SSE_OPEN_GRACE, stop.signal).then(() => undefined);
  const winner = await Promise.race([settled, waited]);
  stop.abort();
  if (winner === undefined) return { events, first };
  const refusal = refusalOf(winner.error);
  if (refusal === undefined) throw winner.error;
  return { refusal };
}

/** When a stream's instance stops: the signal that it does, and what lets go of the stream's watch. */
export interface SseDrain {
  readonly signal: AbortSignal;
  readonly leave: () => void;
}

/** Returns the iterator, which it does only once the read it is in has ended: a drain does not wait for a store that answers late. */
async function letGo(
  events: AsyncIterator<SequencedExecutionEvent>,
  isDrained: boolean,
): Promise<void> {
  const returned = events.return?.();
  if (isDrained) returned?.catch(() => undefined);
  else await returned;
}

/**
 * The frames of an opened stream: the retry hint, each event, a keep-alive comment when it idles; an error ends it as a frame,
 * the drain of its instance with the hint again (#1617).
 */
export async function* framesOf(
  opened: Exclude<OpenedSse, { refusal: SseRefusal }>,
  clock: Clock,
  drain?: SseDrain,
): AsyncGenerator<string> {
  yield RETRY_FRAME;
  let isDrained = false;
  let pending = opened.first;
  try {
    for (;;) {
      const step = await awaitedStep(pending, clock, drain?.signal);
      if (step === "drained") {
        isDrained = true;
        // Stryker disable next-line OptionalChaining: equivalent: awaitedStep only returns "drained" when drain?.signal is defined and aborted
        drain?.leave();
        yield RETRY_FRAME;
        return;
      }
      if (step === "idle") {
        yield KEEP_ALIVE_COMMENT;
        continue;
      }
      if (step.value.done === true) return;
      yield frameOf(step.value.value);
      pending = opened.events.next();
    }
  } catch (error) {
    yield errorFrameOf(error);
  } finally {
    await letGo(opened.events, isDrained);
  }
}
