import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { serveExecutionSse, type OpenedExecutionStream } from "@agboss/core/internal";
import { ExecutionHistoryStatus, type ExecutionHistoryRecord, type Page } from "@agboss/core";
import { compactExecutionOf } from "../operator/compact-execution.js";
import { inspectorPage } from "./inspector-page.js";

/**
 * The live timeline inspector (#1613, `agboss dev --inspect`, `agboss hub ui --live`): a server on 127.0.0.1 only, behind a random
 * 256-bit bearer token (`Authorization: Bearer …`, or `?token=` for the page the browser opens), that serves the execution
 * streams of the application as server-sent events and a page that follows one. Nothing is served without the token (`401`),
 * nothing for a `Host` that is not its own (`403`), no CORS header is ever sent, and it only reads: it answers GET. A request
 * whose URL cannot be read is `400`.
 */

/** The kept executions the picker lists (#1613): the records `agboss executions list` reads. */
export type ExecutionLister = (query: {
  readonly tenantId?: string;
  readonly status?: ExecutionHistoryStatus;
  readonly limit: number;
}) => Promise<Page<ExecutionHistoryRecord>>;

/** The running inspector. */
export interface Inspector {
  readonly url: string;
  readonly port: number;
  /** Printed once, by the command that started it. */
  readonly token: string;
  close(): Promise<void>;
}

export const sameToken = (given: string | null | undefined, token: string): boolean => {
  if (given === null || given === undefined) return false;
  const left = Buffer.from(given);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** The token a request carries: the bearer header, else the query's `token`. */
export const tokenOf = (request: IncomingMessage, url: URL): string | null => {
  const header = request.headers.authorization;
  if (header?.startsWith("Bearer ") === true) return header.slice("Bearer ".length);
  return url.searchParams.get("token");
};

/** The path of one execution's stream (a function: a module-level constant is not mutated by a run that keeps the module loaded). */
const streamPattern = (): RegExp => /^\/api\/executions\/([^/]+)\/stream$/u;

function refuse(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  response.end(text);
}

/** What a request whose URL cannot be read is told. */
const unreadable = (): [number, string] => [400, "the inspector cannot read the request's URL"];

/** The URL of a request that is let in, else what it is refused for: a wrong `Host` (before anything else is read), no token, a write. */
function admitted(request: IncomingMessage, port: number, token: string): URL | [number, string] {
  const { host } = request.headers;
  if (host !== `127.0.0.1:${String(port)}` && host !== `localhost:${String(port)}`)
    return [403, "the inspector answers only on 127.0.0.1 and its own port"];
  const target = String(request.url);
  const base = "http://127.0.0.1";
  if (!URL.canParse(target, base)) return unreadable();
  const url = new URL(target, base);
  if (!sameToken(tokenOf(request, url), token))
    return [401, "the inspector needs the token it printed"];
  if (request.method !== "GET" && request.method !== "HEAD")
    return [405, "the inspector only reads: GET"];
  return url;
}

/** The page. */
function page(response: ServerResponse, token: string): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
  });
  response.end(inspectorPage(token));
}

/** The picker's list: the kept executions of a tenant, compact, newest page first; with no records kept, none. */
async function listed(
  list: ExecutionLister | undefined,
  url: URL,
  response: ServerResponse,
): Promise<void> {
  const tenantId = url.searchParams.get("tenantId") ?? undefined;
  const given = url.searchParams.get("status") ?? undefined;
  const status = Object.values(ExecutionHistoryStatus).find((one) => one === given);
  if (given !== undefined && status === undefined) {
    response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
    response.end('{"error":"status is one of the history statuses"}');
    return;
  }
  try {
    const page = await (list?.({
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(status === undefined ? {} : { status }),
      limit: 100,
    }) ?? Promise.resolve({ items: [] }));
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ items: page.items.map(compactExecutionOf) }));
  } catch {
    // the page names no cause: a store's message is not a thing to show a browser
    response.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    response.end('{"error":"the executions could not be listed"}');
  }
}

/** The answer to one request; what it throws is answered by `failed`. */
async function answer(
  opened: OpenedExecutionStream,
  settings: { readonly port: number; readonly token: string; readonly list?: ExecutionLister },
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = admitted(request, settings.port, settings.token);
  if (Array.isArray(url)) {
    refuse(response, ...url);
    return;
  }
  if (url.pathname === "/") {
    page(response, settings.token);
    return;
  }
  if (url.pathname === "/api/executions") {
    await listed(settings.list, url, response);
    return;
  }
  const found = streamPattern().exec(url.pathname);
  if (found?.[1] === undefined) {
    refuse(response, 404, `nothing at ${url.pathname}`);
    return;
  }
  let executionId: string;
  try {
    executionId = decodeURIComponent(found[1]);
  } catch {
    refuse(response, ...unreadable());
    return;
  }
  const tenantId = url.searchParams.get("tenantId") ?? undefined;
  // the operator's view: this is the developer's own machine, behind the token
  await serveExecutionSse(opened, opened.clock, executionId, request, response, {
    view: "operator",
    ...(tenantId === undefined ? {} : { tenantId }),
  });
}

/** A request that failed for a reason nobody named (#1609): `500` with no cause, or its answer cut when it had begun. */
function failed(response: ServerResponse): void {
  if (response.headersSent) response.destroy();
  else refuse(response, 500, "the request could not be answered");
}

/** The server of `opened`'s streams on `port` (0: a free one). */
export async function startInspector(
  opened: OpenedExecutionStream,
  options: { readonly port: number; readonly list?: ExecutionLister },
): Promise<Inspector> {
  const settings = {
    port: options.port,
    list: options.list,
    token: randomBytes(32).toString("hex"),
  };
  const server: Server = createServer((request, response) => {
    answer(opened, settings, request, response).catch(() => {
      failed(response);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  settings.port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(settings.port)}/?token=${settings.token}`,
    port: settings.port,
    token: settings.token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
