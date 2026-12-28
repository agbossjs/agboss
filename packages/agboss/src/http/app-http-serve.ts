import type { IncomingMessage, ServerResponse } from "node:http";
import type { App } from "../app/types.js";
import type { HealthReport } from "../health/health-check.js";
import { detailOf, livenessOf, readinessOf, type JsonAnswer } from "./app-http-probes.js";
import type { RouteTable } from "./app-http-routes.js";
import type { AppHttpOptions } from "./app-http-types.js";
import { serveRawWebhook } from "./app-http-webhook.js";

const BAD_REQUEST = 400;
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
  /** A probe was answered from `report`, the whole of it: the log and `onError` are told when what is unhealthy changes. */
  readonly probed: (
    probe: "liveness" | "readiness",
    report: HealthReport,
    req: IncomingMessage,
  ) => void;
}

function writeJson(res: ServerResponse, answer: JsonAnswer): void {
  res.writeHead(answer.status, { "content-type": "application/json" });
  res.end(JSON.stringify(answer.body));
}

/**
 * The literal path of a request target (before `?`), or `undefined` when it is no path of ours: it does not start with a
 * single `/`, or the URL parser would resolve it to another one (`/a/../b`, `/%2e%2e/b`, `//host/b`) — a route is matched
 * on what was sent, never on what a parser makes of it.
 */
function literalPathOf(target: string | undefined): string | undefined {
  const url = target ?? "/";
  const query = url.indexOf("?");
  const path = query === -1 ? url : url.slice(0, query);
  if (!path.startsWith("/") || path.startsWith("//")) return undefined;
  if (path.includes("#")) return undefined;
  return URL.parse(path, "http://adapter")?.pathname === path ? path : undefined;
}

/** What waits for a connection to close, under one listener of its socket however many requests are on it. */
const awaitingClose = new WeakMap<IncomingMessage["socket"], Set<() => void>>();

function closeWaitersOf(socket: IncomingMessage["socket"]): Set<() => void> {
  const known = awaitingClose.get(socket);
  if (known !== undefined) return known;
  const waiters = new Set<() => void>();
  awaitingClose.set(socket, waiters);
  socket.once("close", () => {
    for (const waiter of [...waiters]) waiter();
  });
  return waiters;
}

/**
 * The answer is over: its last byte has left the process, or it is destroyed, or its connection is — which the answer to a request sent behind
 * another on the same connection is not told of.
 */
export function answered({ socket }: IncomingMessage, res: ServerResponse): Promise<void> {
  if (res.writableFinished || res.destroyed || socket.destroyed) return Promise.resolve();
  const waiters = closeWaitersOf(socket);
  return new Promise((resolve) => {
    const over = (): void => {
      // Stryker disable next-line CallExpression: waiters is private and resolving an already-resolved Promise on socket close is a no-op
      waiters.delete(over);
      resolve();
    };
    waiters.add(over);
    res.once("close", over);
    res.once("finish", over);
  });
}

/** Serves a probe: `GET` and `HEAD` only, the answer of the probe the path names. */
async function serveProbe(
  serving: Serving,
  kind: "liveness" | "readiness" | "detail",
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { app, options } = serving;
  if (!PROBE_METHODS.has(req.method ?? "GET")) {
    res.writeHead(METHOD_NOT_ALLOWED, { allow: "GET, HEAD" }).end();
    return;
  }
  const readiness = {
    readyWhenBusy: options.readyWhenBusy ?? false,
    isDraining: serving.isDraining(),
  };
  const answer =
    kind === "liveness"
      ? await livenessOf(app)
      : kind === "detail"
        ? await detailOf(app)
        : await readinessOf(app, readiness);
  if (
    answer.report !== undefined &&
    // Stryker disable next-line ConditionalExpression: detailOf never sets answer.report
    kind !== "detail"
  )
    serving.probed(kind, answer.report, req);
  writeJson(res, answer);
}

/** Serves one request: the probe, the webhook or the node handler its path names, or `404`; resolves when its handler
 * is done, rejects when its handler did. */
export async function serveRequest(
  serving: Serving,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { routes } = serving;
  const path = literalPathOf(req.url);
  if (path === undefined) {
    res.writeHead(BAD_REQUEST).end();
    return;
  }
  const target = routes.find(path);
  if (target === undefined) {
    res.writeHead(NOT_FOUND).end();
    return;
  }
  if (target.kind === "liveness" || target.kind === "readiness" || target.kind === "detail") {
    await serveProbe(serving, target.kind, req, res);
    return;
  }
  if (target.kind === "raw")
    await serveRawWebhook(req, res, target, (error) => {
      serving.failed(error, req);
    });
  else await target.handler(req, res);
}
