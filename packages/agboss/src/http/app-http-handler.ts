import type { IncomingMessage, ServerResponse } from "node:http";
import { notifyHost } from "../a2a/a2a-caller-gate.js";
import type { App } from "../app/types.js";
import { Clock, keepingAlive } from "../infrastructure/clock.js";
import { frameworkLogOf, Logger } from "../infrastructure/logger.js";
import { logLineOf, reportLineOf } from "./app-http-probes.js";
import { fetchedThrough } from "./app-fetch-bridge.js";
import { deadlineOf, drainPlanOf, idle, type DrainDeadline } from "./app-http-drain.js";
import { drainStreams } from "./stream-drain.js";
import { answered, serveRequest, type Serving } from "./app-http-serve.js";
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
  /** Waits `preStopDrainDelay`, or until `signal` aborts. */
  waitPreStop(signal?: AbortSignal): Promise<void>;
  /** Every answer from this call on, those being made included, says `Connection: close`: no request follows it on its connection. */
  closeConnections(): void;
  /** Ends the framework's own resumable streams, each with a retry hint: they do not hold the drain, nor count as cut. */
  closeStreams(): void;
  /** The deadline of the rest of the drain, from now: what `preStopDrainDelay` left of `drainTimeout`. */
  deadline(): DrainDeadline;
  /** Waits for the requests in flight and the mounts' `settled()`, until `deadline` at most; `false`, and a line of the log, when it was cut short. */
  waitIdle(deadline: DrainDeadline): Promise<boolean>;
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

/** The answers not yet whole, in the order they were asked for, each with its connection. */
type Answering = Map<ServerResponse, IncomingMessage["socket"]>;

/** Has the last answer of each connection close it: said by an earlier one, it would drop the answers behind it. */
function closeSayerOf(answering: Answering): () => void {
  /** The answers told to close their connection. */
  const closers = new WeakSet<ServerResponse>();
  return () => {
    const last = new Map([...answering].map(([res, socket]) => [socket, res] as const));
    for (const [res, socket] of answering) {
      const isLast = last.get(socket) === res;
      if (isLast) closers.add(res);
      if (isLast || closers.delete(res)) res.shouldKeepAlive = !isLast;
    }
  };
}

/** The requests an adapter is serving, and what its drain asks of them. */
function requestsOf(serving: Serving) {
  const { failed } = serving;
  const inFlight = new Set<Promise<void>>();
  const answering: Answering = new Map();
  const sayClose = closeSayerOf(answering);
  let begun = 0;
  let isClosing = false;

  const refuse = (error: unknown, req: IncomingMessage, res: ServerResponse): void => {
    failed(error, req);
    if (res.headersSent) {
      // an answer that was ended is whole, though it may still be on its way out
      if (!res.writableEnded) res.destroy();
      return;
    }
    // what the handler set for the answer it did not give (a length, a cookie) is not this one's
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    res.writeHead(INTERNAL_ERROR).end();
  };

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    // Stryker disable next-line AssignmentOperator: begun is only compared with !== against its prior value in idle(), so += 1 and -= 1 are equivalent
    begun += 1;
    answering.set(res, req.socket);
    if (isClosing) sayClose();
    const task: Promise<void> = serveRequest(serving, req, res)
      .catch((error: unknown) => {
        refuse(error, req, res);
      })
      .then(() => answered(req, res))
      .finally(() => {
        inFlight.delete(task);
        answering.delete(res);
      });
    inFlight.add(task);
  };

  return {
    listener,
    closeConnections: (): void => {
      isClosing = true;
      sayClose();
    },
    unanswered: (): number => inFlight.size,
    idle: (): Promise<void> =>
      idle({
        inFlight,
        begun: () => begun,
        settled: serving.routes.settled,
        failed,
      }),
  };
}

/** Waits for the work to be over, within a deadline: whether it is, said in the log, once, when it is not. */
function idleWaitOf(
  { idle: allIdle, unanswered }: ReturnType<typeof requestsOf>,
  log: ReturnType<typeof frameworkLogOf>,
): (until: DrainDeadline) => Promise<boolean> {
  let isTold = false;
  return async (until) => {
    const isIdle = await until.within(allIdle());
    if (!isIdle && !isTold) {
      isTold = true;
      log.warn(
        "http.drain-cut-short",
        `the drain ended before the work did: ${String(unanswered())} requests were still being answered, or the settled() of a mount had not resolved`,
      );
    }
    return isIdle;
  };
}

/** `createAppHttpHandler` with its drain in phases (`serveAppHttp` closes its connections between them). */
export function adapterOf<TApp>(app: App<TApp>, options: AppHttpOptions): AppHttpAdapter {
  const plan = drainPlanOf(options);
  const routes = routeTableOf(app, options);
  const clock = app.resolve(Clock);
  const log = frameworkLogOf(app.resolve(Logger), clock);
  let isDraining = false;
  const requests = requestsOf({
    app,
    routes,
    options,
    isDraining: () => isDraining,
    ...reportersOf(options, log),
  });
  const { listener, closeConnections } = requests;

  const begin = (): void => {
    isDraining = true;
  };
  const waitPreStop = async (signal?: AbortSignal): Promise<void> => {
    if (plan.preStop > 0) await clock.sleep(plan.preStop, signal);
  };
  const closeStreams = (): void => {
    drainStreams(app);
  };
  const deadline = (): DrainDeadline => deadlineOf(clock, plan.requests);
  const waitIdle = idleWaitOf(requests, log);
  return {
    begin,
    waitPreStop,
    closeConnections,
    closeStreams,
    deadline,
    waitIdle,
    handler: {
      listener,
      fetch: (request) => fetchedThrough(listener, request),
      // its waits are on the clock, whose timers let a process exit
      drain: () =>
        keepingAlive(async () => {
          begin();
          await waitPreStop();
          closeStreams();
          const until = deadline();
          await waitIdle(until);
          until.cut();
        }),
    },
  };
}
