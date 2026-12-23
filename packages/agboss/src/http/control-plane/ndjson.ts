import type { ServerResponse } from "node:http";

/**
 * A stream of JSON lines (#1626): `application/x-ndjson`, one value a line (a text is a line already), written as it is made. The status is
 * decided by the first line — a failure before it is an ordinary refusal — and a failure after it is a last line
 * `{ "kind": "error", "code": … }` and the end of the stream: a client never reads a cut stream as a whole one.
 */

/** Runs `produce`, which writes lines; answers `undefined` (the route has answered itself). */
export async function streamOf(
  res: ServerResponse,
  produce: (write: (line: unknown) => Promise<void>) => Promise<void>,
): Promise<undefined> {
  const write = async (line: unknown): Promise<void> => {
    if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson" });
    const text = typeof line === "string" ? line : JSON.stringify(line);
    if (!res.write(`${text}\n`)) await new Promise<void>((resolve) => res.once("drain", resolve));
  };
  try {
    await produce(write);
  } catch (error) {
    if (!res.headersSent) throw error;
    res.write(`${JSON.stringify({ kind: "error", code: "control.stream-failed" })}\n`);
  }
  if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson" });
  res.end();
  return undefined;
}
