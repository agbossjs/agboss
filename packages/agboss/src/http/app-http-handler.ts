import type { IncomingMessage, ServerResponse } from "node:http";
import { notifyHost } from "../a2a/a2a-caller-gate.js";
import type { App, CloseOptions } from "../app/types.js";
import { Clock } from "../infrastructure/clock.js";
import { frameworkLogOf, Logger } from "../infrastructure/logger.js";
import { seconds, type Milliseconds } from "../units/index.js";
import type { HealthReport } from "../health/health-check.js";
import { logLineOf, reportLineOf } from "./app-http-probes.js";
import { fetchedThrough } from "./app-fetch-bridge.js";
import { serveRequest, type Serving } from "./app-http-serve.js";
import { routeTableOf, type RouteTable } from "./app-http-routes.js";
import type { AppHttpHandler, AppHttpOptions } from "./app-http-types.js";

/** As long as `app.close` waits by default. */
const DRAIN_TIMEOUT = seconds(25);
const INTERNAL_ERROR = 500;

/** What the drain waits for: the requests in flight, then the mounts' `settled()`, until both are still. */
async function idle(
  inFlight: ReadonlySet<Promise<void>>,
  settled: RouteTable["settled"],
  failed: (error: unknown) => void,
): Promise<void> {
  do {
    await Promise.all([...inFlight]);
    const results = await Promise.allSettled(settled.map((hook) => hook()));
    for (const result of results) if (result.status === "rejected") failed(result.reason);
  } while (inFlight.size > 0);
}

/**
 * The adapter (#1617): `/livez` and `/readyz` of the application's health, every mounted `@A2AEndpoint` / `@McpEndpoint`,
 * webhook (a node handler or a raw-body one), route and the control plane, as a node listener and a fetch function, and the
 * drain that stops it cleanly: `/readyz` is `503` from the first moment, then the requests in flight and every `settled()`
 * are awaited. A path no mount takes is `404`. Two mounts that take one path are refused now, before anything listens
 * (`ConfigError.Option`), and so is an endpoint the application does not list.
 */
export function createAppHttpHandler<TApp>(
  app: App<TApp>,
  options: AppHttpOptions = {},
): AppHttpHandler {
  return adapterOf(app, options).handler;
}

/** The phases of a drain, apart: what a server that owns its sockets runs between them. */
export interface AppHttpAdapter {
  readonly handler: AppHttpHandler;
  /** `/readyz` is `503` from this call on. */
  begin(): void;
  /** Waits `preStopDrainDelay`. */
  waitPreStop(): Promise<void>;
  /** Waits for the requests in flight and the mounts' `settled()`, at most `timeout`; resolves `false` when it ran out. */
  waitIdle(timeout: Milliseconds): Promise<boolean>;
}

/** Whether the requests in flight and the mounts' `settled()` finished within `timeout`; `false` when it ran out. */
async function idleWithin(
  parts: {
    readonly inFlight: ReadonlySet<Promise<void>>;
    readonly settled: Parameters<typeof idle>[1];
    readonly failed: Parameters<typeof idle>[2];
    readonly clock: Clock;
  },
  timeout: Milliseconds,
): Promise<boolean> {
  const stop = new AbortController();
  try {
    return await Promise.race([
      idle(parts.inFlight, parts.settled, parts.failed).then(() => true),
      parts.clock.sleep(timeout, stop.signal).then(() => false),
    ]);
  } finally {
    stop.abort();
  }
}

/** How the adapter says what went wrong: the log is told what, `onError` the whole of it. */
function reportersOf(
  options: AppHttpOptions,
  log: ReturnType<typeof frameworkLogOf>,
): Pick<Serving, "failed" | "unhealthy"> {
  const failed = (error: unknown, req?: IncomingMessage): void => {
    const what = error instanceof Error ? error.name : typeof error;
    log.error("http.listener-failed", `the HTTP adapter failed to serve a request: ${what}`);
    if (req !== undefined) notifyHost(options.onError, error, req);
  };

  // the caller of a probe is told the verdict; the host is told why
  const unhealthy = (report: HealthReport, req: IncomingMessage): void => {
    log.warn(
      "http.probe-not-ready",
      `a probe answered 503 (${report.status}: ${logLineOf(report)})`,
    );
    notifyHost(
      options.onError,
      Object.assign(new Error(`a probe answered 503 (${report.status}: ${reportLineOf(report)})`), {
        report,
      }),
      req,
    );
  };
  return { failed, unhealthy };
}

/** `createAppHttpHandler` with its drain in phases (`serveAppHttp` closes idle connections between them). */
export function adapterOf<TApp>(app: App<TApp>, options: AppHttpOptions): AppHttpAdapter {
  const routes = routeTableOf(app, options);
  const clock = app.resolve(Clock);
  const log = frameworkLogOf(app.resolve(Logger), clock);
  const inFlight = new Set<Promise<void>>();
  let isDraining = false;

  const { failed, unhealthy } = reportersOf(options, log);

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    const task: Promise<void> = serveRequest(
      { app, routes, options, isDraining: () => isDraining, failed, unhealthy },
      req,
      res,
    )
      .catch((error: unknown) => {
        failed(error, req);
        if (res.headersSent) res.destroy();
        else res.writeHead(INTERNAL_ERROR).end();
      })
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  };

  const begin = (): void => {
    isDraining = true;
  };
  const waitPreStop = async (): Promise<void> => {
    if (options.preStopDrainDelay !== undefined) await clock.sleep(options.preStopDrainDelay);
  };
  const waitIdle = (timeout: Milliseconds): Promise<boolean> =>
    idleWithin({ inFlight, settled: routes.settled, failed, clock }, timeout);
  return {
    begin,
    waitPreStop,
    waitIdle,
    handler: {
      listener,
      fetch: (request) => fetchedThrough(listener, request),
      async drain(close?: CloseOptions): Promise<void> {
        begin();
        await waitPreStop();
        await waitIdle(close?.timeout ?? DRAIN_TIMEOUT);
      },
    },
  };
}
