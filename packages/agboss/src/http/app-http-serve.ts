import type { IncomingMessage, ServerResponse } from "node:http";
import type { App } from "../app/types.js";
import { livenessOf, readinessOf, type JsonAnswer } from "./app-http-probes.js";
import type { RouteTable } from "./app-http-routes.js";
import type { AppHttpOptions } from "./app-http-types.js";
import { serveRawWebhook } from "./app-http-webhook.js";

const NOT_FOUND = 404;
const METHOD_NOT_ALLOWED = 405;
const PROBE_METHODS = new Set(["GET", "HEAD"]);

/** What serving a request needs of its adapter. */
export interface Serving {
  readonly app: App;
  readonly routes: RouteTable;
  readonly options: AppHttpOptions;
  readonly isDraining: () => boolean;
  readonly failed: (error: unknown, req?: IncomingMessage) => void;
}

function writeJson(res: ServerResponse, answer: JsonAnswer): void {
  res.writeHead(answer.status, { "content-type": "application/json" });
  res.end(JSON.stringify(answer.body));
}

/** The request is over: its response closed, finished or destroyed. */
const answered = (res: ServerResponse): Promise<void> =>
  res.writableFinished || res.destroyed
    ? Promise.resolve()
    : new Promise((resolve) => {
        res.once("close", resolve);
        res.once("finish", resolve);
      });

/** Serves one request: the probe, the webhook or the node handler its path names, or `404`; resolves when it is answered. */
export async function serveRequest(
  serving: Serving,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { app, routes, options } = serving;
  const target = routes.find(new URL(req.url ?? "/", "http://adapter").pathname);
  if (target === undefined) {
    res.writeHead(NOT_FOUND).end();
    return;
  }
  if (target.kind === "liveness" || target.kind === "readiness") {
    if (!PROBE_METHODS.has(req.method ?? "GET")) {
      res.writeHead(METHOD_NOT_ALLOWED, { allow: "GET, HEAD" }).end();
      return;
    }
    writeJson(
      res,
      target.kind === "liveness"
        ? await livenessOf(app)
        : await readinessOf(app, {
            readyWhenBusy: options.readyWhenBusy ?? false,
            isDraining: serving.isDraining(),
          }),
    );
    return;
  }
  if (target.kind === "raw")
    await serveRawWebhook(req, res, target, (error) => {
      serving.failed(error, req);
    });
  else target.handler(req, res);
  await answered(res);
}
