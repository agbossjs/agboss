import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { App, CloseOptions } from "../app/types.js";
import { Clock } from "../infrastructure/clock.js";
import { frameworkLogOf, Logger } from "../infrastructure/logger.js";
import { ms, seconds } from "../units/index.js";
import { adapterOf, type AppHttpAdapter } from "./app-http-handler.js";
import type { RunningAppHttpServer, ServeAppHttpOptions } from "./app-http-types.js";

const SIGNALS = ["SIGTERM", "SIGINT"] as const;
const IDLE_SWEEP = ms(50);

/** Closes the idle connections every `IDLE_SWEEP` until aborted: a keep-alive connection that went idle during the drain. */
function sweepingIdle(server: Server, clock: Clock): AbortController {
  const sweep = new AbortController();
  void (async () => {
    while (!sweep.signal.aborted) {
      await clock.sleep(IDLE_SWEEP, sweep.signal);
      server.closeIdleConnections();
    }
  })();
  return sweep;
}

const listening = (server: Server, port: number, host: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

const closed = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });

type Log = ReturnType<typeof frameworkLogOf>;

/** The card of an endpoint names where callers reach it: with no `publicUrl` that is this host alone. */
function warnOfLocalUrl(options: ServeAppHttpOptions, log: Log): void {
  if (options.publicUrl !== undefined || (options.endpoints ?? []).length === 0) return;
  log.warn(
    "http.public-url-defaulted",
    "no publicUrl is set: the cards of the endpoints name http://localhost, which only this host reaches",
  );
}

/** The exit code of a stop a signal began: `0`, or `1` and a line of the log when it failed. */
function exitingWith(stopped: Promise<void>, log: Log): void {
  stopped.then(
    () => {
      process.exitCode = 0;
    },
    (error: unknown) => {
      const what = error instanceof Error ? error.name : typeof error;
      log.error("http.close-failed", `the application did not close cleanly: ${what}`);
      process.exitCode = 1;
    },
  );
}

/**
 * The HTTP part of a stop, `drainTimeout` at most or until `cut` aborts: no new connection, no request after the one a
 * connection is on, then what is in flight and what the mounts still do. Connections node does not call idle (one that never
 * sent a request, one still uploading) are closed after the wait, and the wait is asked once more: a request may have been
 * taken between the two.
 */
async function drained(
  server: Server,
  adapter: AppHttpAdapter,
  { clock, cut }: { readonly clock: Clock; readonly cut: AbortSignal },
): Promise<void> {
  adapter.begin();
  await adapter.waitPreStop(cut);
  const deadline = adapter.deadline();
  cut.addEventListener("abort", deadline.cut, { once: true });
  if (cut.aborted) deadline.cut();
  adapter.closeConnections();
  const done = closed(server);
  const sweep = sweepingIdle(server, clock);
  try {
    server.closeIdleConnections();
    await adapter.waitIdle(deadline);
    server.closeAllConnections();
    await deadline.within(done);
    await adapter.waitIdle(deadline);
  } finally {
    sweep.abort();
    deadline.cut();
  }
}

interface Stopper {
  stop(options: CloseOptions | undefined): Promise<void>;
  /** Cuts the drain, and has `app.close` interrupt the running steps at once and hand them over. */
  interrupt(): void;
}

const INTERRUPTING: CloseOptions = { timeout: seconds(0) };

/** The stop of a server, begun once however often it is asked for: the drain, then `app.close`, whatever became of the drain. */
function stopperOf(
  app: Pick<App, "close">,
  { drain, ended }: { drain: (cut: AbortSignal) => Promise<void>; ended: () => void },
): Stopper {
  const cut = new AbortController();
  let isClosing = false;
  let stopping: Promise<void> | undefined;
  return {
    stop(options) {
      stopping ??= (async () => {
        try {
          await drain(cut.signal);
        } finally {
          isClosing = true;
          try {
            await app.close(cut.signal.aborted ? INTERRUPTING : options);
          } finally {
            ended();
          }
        }
      })();
      return stopping;
    },
    interrupt() {
      cut.abort();
      // the close it hurries is awaited by `stop`, which says how it failed
      if (isClosing) app.close(INTERRUPTING).catch(() => undefined);
    },
  };
}

/**
 * `SIGTERM` / `SIGINT` until the function returned is called: the first stops the server, a second cuts the wait and interrupts the steps. The
 * listeners stay to the end, since a signal nobody listens for kills the process, in the middle of `app.close` too.
 */
function handlingSignals(stopper: Stopper, log: Log): () => void {
  let isSignalled = false;
  const onSignal = (): void => {
    if (isSignalled) {
      stopper.interrupt();
      return;
    }
    isSignalled = true;
    exitingWith(stopper.stop(undefined), log);
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  return () => {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  };
}

/**
 * `createAppHttpHandler` on a `node:http` server (#1617). `close()` — and the first `SIGTERM` / `SIGINT` — runs the drain in its
 * order: `/readyz` is `503` at once, the connections stay open for `preStopDrainDelay` (the balancer is still taking the
 * pod out), then the server stops listening and closes the idle connections, the requests in flight and every `settled()` are
 * awaited (what `preStopDrainDelay` left of `drainTimeout`; every connection left is closed then), and last `app.close(options)` runs with the
 * whole of its own timeout — nothing of it is spent on the drain. A second signal cuts the wait and interrupts the running steps.
 */
export async function serveAppHttp<TApp>(
  app: App<TApp>,
  options: ServeAppHttpOptions = {},
): Promise<RunningAppHttpServer> {
  let port = 0;
  const clock = app.resolve(Clock);
  const log = frameworkLogOf(app.resolve(Logger), clock);
  warnOfLocalUrl(options, log);
  const adapter = adapterOf(app, {
    ...options,
    publicUrl: options.publicUrl ?? (() => `http://localhost:${String(port)}`),
  });
  const server = createServer(adapter.handler.listener);
  await listening(server, options.port ?? 8080, options.host ?? "0.0.0.0");
  port = (server.address() as AddressInfo).port;
  let release: () => void = () => undefined;
  const stopper = stopperOf(app, {
    drain: (cut) => drained(server, adapter, { clock, cut }),
    ended: () => {
      release();
    },
  });
  if (options.handleSignals ?? true) release = handlingSignals(stopper, log);
  return {
    port,
    url: `http://localhost:${String(port)}`,
    close: (given) => stopper.stop(given),
  };
}
