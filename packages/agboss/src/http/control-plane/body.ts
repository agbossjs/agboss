import type { IncomingMessage } from "node:http";
import { ControlPlaneRefusal } from "./refusal.js";

/**
 * The JSON body of a mutating request (#1626): read up to a bound, an object, and only the keys the route takes — a body
 * that names `actor`, `ownerId` where the route takes none, or anything else it does not know, is `400`: attribution
 * is the principal's, never the request's.
 */

const invalid = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.body-invalid", message);

/** The request's body as text; `413` once it is over `max` bytes (the rest is not read). */
async function textOf(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw new ControlPlaneRefusal(413, "control.body-too-large", "the request body is too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The body as an object with at most `keys`; an absent body is `{}`. */
export async function bodyOf(
  req: IncomingMessage,
  max: number,
  keys: readonly string[],
): Promise<Readonly<Record<string, unknown>>> {
  const text = await textOf(req, max);
  if (text === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("the request body is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw invalid("the request body is not a JSON object");
  const unknown = Object.keys(parsed).filter((key) => !keys.includes(key));
  if (unknown.length > 0) throw invalid("the request body names a field this route does not take");
  return parsed as Record<string, unknown>;
}
