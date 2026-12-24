import { bytesUpTo } from "../../cloud/bounded-body.js";
import type { S3Answer } from "./s3-answers.js";

/**
 * The bytes of an S3 request as they move (#1400): what tells a slow upload or download, which goes on, from one that
 * hangs.
 */

/** How much of a file is handed over at once: what must move within the driver's `commandTimeout`. */
const PIECE = 64 * 1024;

/** How much of an answer that is no success is read: its error code. */
const REFUSAL_BYTES = 4096;

/**
 * A request with its body. A larger one is a stream, a piece handed over as the connection has taken the one before
 * (`moved`), its length said beforehand: S3 takes no body of unknown length.
 */
export function uploadOf(
  init: RequestInit,
  body: Uint8Array | undefined,
  moved: () => void,
): RequestInit {
  if (body === undefined) return init;
  if (body.byteLength <= PIECE) return { ...init, body: Buffer.from(body) };
  const headers = new Headers(init.headers);
  headers.set("content-length", String(body.byteLength));
  let sent = 0;
  const pieces = new ReadableStream<Uint8Array>(
    {
      pull: (to) => {
        moved();
        to.enqueue(body.subarray(sent, sent + PIECE));
        sent += PIECE;
        if (sent >= body.byteLength) to.close();
      },
    },
    // none made ahead: a piece asked for is a piece taken
    { highWaterMark: 0 },
  );
  return { ...init, headers, body: pieces, duplex: "half" };
}

/** An answer with its body read: the whole of a success, of a refusal only its start. */
export async function answerOf(sent: Promise<Response>, moved: () => void): Promise<S3Answer> {
  const response = await sent;
  moved();
  const { status, ok, headers } = response;
  const body = await bytesUpTo(response, ok ? Infinity : REFUSAL_BYTES, moved);
  return { status, ok, headers, body };
}
