import { ConfigError } from "../core/error-families/config-errors.js";

/**
 * A body read to its end only while it stays within a bound (#1618): a service that answers without end is
 * stopped at the bound, not read into memory. Time alone bounds nothing: a fast endless answer fits any timeout.
 */

/**
 * The body of `response` up to `most` bytes and one more — enough to tell a body that runs past `most` — the
 * rest not read (its stream cancelled).
 */
export async function bytesUpTo(response: Response, most: number): Promise<Uint8Array> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  // the next read is the loop's step: a mutant of its body cannot hang it
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    const kept = read.value.subarray(0, most + 1 - size);
    chunks.push(kept);
    size += kept.byteLength;
    if (size > most) {
      // not awaited: a cancel of one branch of a cloned body settles only once its other branch is cancelled too
      void reader.cancel().catch(() => undefined);
      break;
    }
  }
  const joined = Buffer.concat(chunks, size);
  return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
}

/** The body of `response` when it holds at most `most` bytes; none when it runs past them (the rest is not read). */
export async function bytesWithin(
  response: Response,
  most: number,
): Promise<Uint8Array | undefined> {
  const bytes = await bytesUpTo(response, most);
  return bytes.byteLength > most ? undefined : bytes;
}

/** The body of `response` as text when it holds at most `most` bytes; none past them (the rest is not read). */
export async function textOrNoneWithin(
  response: Response,
  most: number,
): Promise<string | undefined> {
  const bytes = await bytesWithin(response, most);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}

/** The body of `response` as text, or a refusal naming `what` when it runs past `most` bytes. */
export async function textWithin(response: Response, most: number, what: string): Promise<string> {
  const bytes = await bytesWithin(response, most);
  if (bytes === undefined)
    throw new ConfigError.ModelProvider({
      message: `${what} answered more than ${String(most)} bytes`,
    });
  return new TextDecoder().decode(bytes);
}
