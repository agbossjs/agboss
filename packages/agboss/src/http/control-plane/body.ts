import type { IncomingMessage } from "node:http";
import { ControlPlaneRefusal } from "./refusal.js";

/**
 * The JSON body of a mutating request (#1626): read up to a bound, an object, and only the keys the route takes — a body
 * that names `actor`, `ownerId` where the route takes none, or anything else it does not know, is `400`: attribution
 * is the principal's, never the request's.
 */

const invalid = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.body-invalid", message);

const tooLarge = (): ControlPlaneRefusal =>
  new ControlPlaneRefusal(413, "control.body-too-large", "the request body is too large");

/** The request's body as text; `413` if `Content-Length` or the stream exceeds `max` bytes (stops reading without destroying `req` early). */
function textOf(req: IncomingMessage, max: number): Promise<string> {
  const header = req.headers["content-length"];
  const declared =
    typeof header === "string" && /^\d+$/u.test(header.trim()) ? Number(header) : undefined;
  if (declared !== undefined && declared > max) {
    req.pause();
    return Promise.reject(tooLarge());
  }
  if ((req.closed || req.destroyed) && !req.readableEnded)
    return Promise.reject(invalid("the request closed before its body ended"));
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > max) {
        cleanup();
        req.pause();
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (): void => {
      cleanup();
      if (!req.readableEnded) reject(invalid("the request closed before its body ended"));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.once("close", onClose);
  });
}

/** Whether the request says its body is JSON: `application/json`, with any parameters. A cross-site form cannot say it without a preflight. */
const isJson = (req: IncomingMessage): boolean =>
  /^application\/json\s*(;|$)/iu.test(req.headers["content-type"] ?? "");

/** The body as an object with at most `keys`; an absent body is `{}`. A request that does not say it is JSON is `415`. */
export async function bodyOf(
  req: IncomingMessage,
  max: number,
  keys: readonly string[],
): Promise<Readonly<Record<string, unknown>>> {
  if (!isJson(req))
    throw new ControlPlaneRefusal(
      415,
      "control.content-type",
      "the request body is application/json",
    );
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
