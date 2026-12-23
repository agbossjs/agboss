import type { IncomingMessage, ServerResponse } from "node:http";
import { notifyHost } from "../a2a/a2a-caller-gate.js";
import type { App } from "../app/types.js";
import { Clock } from "../infrastructure/clock.js";
import { frameworkLogOf, Logger } from "../infrastructure/logger.js";
import { logLineOf, reportLineOf } from "./app-http-probes.js";
import { fetchedThrough } from "./app-fetch-bridge.js";
import { drainPlanOf, idleWithin } from "./app-http-drain.js";
import { serveRequest, type Serving } from "./app-http-serve.js";
import { routeTableOf } from "./app-http-routes.js";
import type { AppHttpHandler, AppHttpOptions } from "./app-http-types.js";

const INTERNAL_ERROR = 500;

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
  /** Waits for the requests in flight and the mounts' `settled()`, at most what `preStopDrainDelay` left of `drainTimeout`; `false` when it ran out. */
  waitIdle(): Promise<boolean>;
}

/** How the adapter says what went wrong: the log is told what, `onError` the whole of it. */
function reportersOf(
  options: AppHttpOptions,
  log: ReturnType<typeof frameworkLogOf>,
): Pick<Serving, "failed" | "probed"> {
  const failed = (error: unknown, req?: IncomingMessage): void => {
    const what = error instanceof Error ? error.name : typeof error;
    log.error("http.listener-failed", `the HTTP adapter failed to serve a request: ${what}`);
    if (req !== undefined) notifyHost(options.onError, error, req);
  };

  const told = new Map<string, string>();
  // the caller of a probe is told the verdict; the host is told why — once for a verdict, since an orchestrator asks every few
  // seconds and anyone may ask. An instance that is only busy, or draining, is not unhealthy: its 503 is the balancer's alone.
  const probed: Serving["probed"] = (probe, report, req) => {
    const verdict = report.isAlive ? undefined : `${report.status}: ${logLineOf(report)}`;
    if (verdict === told.get(probe)) return;
    if (verdict === undefined) {
      told.delete(probe);
      return;
    }
    told.set(probe, verdict);
    log.warn("http.probe-not-ready", `a probe answered 503 (${verdict})`);
    notifyHost(
      options.onError,
      Object.assign(new Error(`a probe answered 503 (${report.status}: ${reportLineOf(report)})`), {
        report,
      }),
      req,
    );
  };
  return { failed, probed };
}

/** `createAppHttpHandler` with its drain in phases (`serveAppHttp` closes idle connections between them). */
export function adapterOf<TApp>(app: App<TApp>, options: AppHttpOptions): AppHttpAdapter {
  const plan = drainPlanOf(options);
  const routes = routeTableOf(app, options);
  const clock = app.resolve(Clock);
  const log = frameworkLogOf(app.resolve(Logger), clock);
  const inFlight = new Set<Promise<void>>();
  let isDraining = false;

  const { failed, probed } = reportersOf(options, log);

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    const task: Promise<void> = serveRequest(
      { app, routes, options, isDraining: () => isDraining, failed, probed },
      req,
      res,
    )
      .catch((error: unknown) => {
        failed(error, req);
        if (res.headersSent) {
          res.destroy();
          return;
        }
        // what the handler set for the answer it did not give (a length, a cookie) is not this one's
        for (const name of res.getHeaderNames()) res.removeHeader(name);
        res.writeHead(INTERNAL_ERROR).end();
      })
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  };

  const begin = (): void => {
    isDraining = true;
  };
  const waitPreStop = async (): Promise<void> => {
    if (plan.preStop > 0) await clock.sleep(plan.preStop);
  };
  const waitIdle = (): Promise<boolean> =>
    idleWithin({ inFlight, settled: routes.settled, failed, clock }, plan.requests);
  return {
    begin,
    waitPreStop,
    waitIdle,
    handler: {
      listener,
      fetch: (request) => fetchedThrough(listener, request),
      async drain(): Promise<void> {
        begin();
        await waitPreStop();
        await waitIdle();
      },
    },
  };
}
