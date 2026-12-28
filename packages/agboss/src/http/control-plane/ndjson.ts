import type { ServerResponse } from "node:http";
import { timeoutOn, type Clock } from "../../infrastructure/clock.js";
import { seconds } from "../../units/index.js";

/**
 * A stream of JSON lines (#1626): `application/x-ndjson`, one value a line (a text is a line already), written as it is made. The status is
 * decided by the first line — a failure before it is an ordinary refusal — and a failure after it is a last line
 * `{ "kind": "error", "code": … }` and the end of the stream: a client never reads a cut stream as a whole one. A client that
 * hangs up, or stops reading for a minute (on the application's clock), ends the stream: nothing waits on it for ever.
 */

/** How long a reader may take nothing before the stream is cut. */
const STALL = seconds(60);

const failed = new WeakSet<object>();

/** Whether the stream of `res` failed after its first line (for the audit). */
export const wasStreamFailure = (res: object): boolean => failed.has(res);

/** The stream ended because its reader went. */
class StreamAbandonedError extends Error {}

/** Resolves when the socket takes more; rejects when it closes or takes nothing for `STALL`. */
function drained(res: ServerResponse, clock: Clock): Promise<void> {
  return new Promise((resolve, reject) => {
    // Stryker disable next-line ArrowFunction: stall.signal.reason is never read
    const stall = timeoutOn(clock, STALL, () => new StreamAbandonedError());
    const done = (error?: Error): void => {
      stall.release();
      res.off("drain", onDrain);
      res.off("close", onClose);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onDrain = (): void => {
      done();
    };
    const onClose = (): void => {
      done(new StreamAbandonedError());
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    // Stryker disable next-line ObjectLiteral: AbortSignal aborts at most once
    stall.signal.addEventListener("abort", onClose, { once: true });
  });
}

/** Runs `produce`, which writes lines; the last line of one that failed says what `failureOf` tells of its error, by default nothing. Answers `undefined` (the route has answered itself). */
export async function streamOf(
  res: ServerResponse,
  clock: Clock,
  produce: (write: (line: unknown) => Promise<void>) => Promise<void>,
  // Stryker disable next-line ArrowFunction: equivalent: spreading undefined and {} in { ...failureOf(error) } produce the same object
  failureOf: (error: unknown) => Readonly<Record<string, unknown>> = () => ({}),
): Promise<undefined> {
  const write = async (line: unknown): Promise<void> => {
    if (res.destroyed) throw new StreamAbandonedError();
    if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson" });
    const text = typeof line === "string" ? line : JSON.stringify(line);
    // bytes, never a string: on Node 24 a long non-ASCII string may never drain (#1252)
    if (!res.write(Buffer.from(`${text}\n`))) await drained(res, clock);
  };
  try {
    await produce(write);
  } catch (error) {
    if (!res.headersSent) throw error;
    failed.add(res);
    if (error instanceof StreamAbandonedError) {
      res.destroy();
      return undefined;
    }
    const last = { kind: "error", code: "control.stream-failed", ...failureOf(error) };
    res.write(Buffer.from(`${JSON.stringify(last)}\n`));
  }
  if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson" });
  res.end();
  return undefined;
}
