import type { IncomingMessage, ServerResponse } from "node:http";
import { megabytes } from "../units/index.js";
import type { RawBodyWebhookRequest, RawBodyWebhookResponse } from "./app-http-types.js";

const PAYLOAD_TOO_LARGE = 413;
const BAD_GATEWAY = 502;

/** What reading a body came to: its bytes, `over` its bound, or `gone` — the caller hung up. */
type BodyRead = { readonly bytes: Buffer } | "over" | "gone";

/** The body whole; `over` at once when its declared length is above `max`, else at the first byte above it. */
function bodyOf(req: IncomingMessage, max: number): Promise<BodyRead> {
  if (Number(req.headers["content-length"] ?? 0) > max) return Promise.resolve("over");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const take = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= max) {
        chunks.push(chunk);
        return;
      }
      req.off("data", take);
      req.pause();
      resolve("over");
    };
    req.on("data", take);
    req.once("end", () => {
      resolve({ bytes: Buffer.concat(chunks) });
    });
    const gone = (): void => {
      // Stryker disable next-line StringLiteral: serveRawWebhook checks body === "over" then typeof body === "string", so any non-"over" string behaves identically
      resolve("gone"); // after `end` it changes nothing
    };
    req.once("close", gone);
    // node's word for a caller that hung up in the middle of its upload
    req.once("error", gone);
  });
}

/** `413`, and the end of the connection: the rest of the upload is not read, so no other request can follow it. */
function refuse(req: IncomingMessage, res: ServerResponse): void {
  res.once("finish", () => req.destroy());
  res.writeHead(PAYLOAD_TOO_LARGE, { connection: "close" }).end();
}

function write(res: ServerResponse, answer: RawBodyWebhookResponse): void {
  const headers: Record<string, string> = { ...answer.headers };
  if (answer.contentType !== undefined) headers["content-type"] = answer.contentType;
  res.writeHead(answer.status, headers);
  res.end(answer.body);
}

/**
 * Serves a raw-body webhook listener on a node request: the body read within `maxBodyBytes` (`megabytes(1)` by default;
 * over it `413` before the upload ends, the listener not called), the listener's answer written. A listener that rejects is a `502` with no text of
 * the error on the wire, and the error goes to `onError`.
 */
export async function serveRawWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  listener: {
    readonly handler: (request: RawBodyWebhookRequest) => Promise<RawBodyWebhookResponse>;
    readonly maxBodyBytes: number | undefined;
  },
  onError: (error: unknown) => void,
): Promise<void> {
  const body = await bodyOf(req, listener.maxBodyBytes ?? megabytes(1));
  if (body === "over") refuse(req, res);
  if (typeof body === "string") return;
  try {
    write(
      res,
      await listener.handler({
        method: req.method ?? "POST",
        url: req.url ?? "/",
        headers: req.headers,
        body: body.bytes.toString("utf8"),
        rawBody: body.bytes,
      }),
    );
  } catch (error) {
    onError(error);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.statusMessage = ""; // a head node refused leaves its own reason phrase here
    write(res, { status: BAD_GATEWAY });
  }
}
