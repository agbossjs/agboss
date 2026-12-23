import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { App, CloseOptions } from "../app/types.js";
import { Clock } from "../infrastructure/clock.js";
import { frameworkLogOf, Logger } from "../infrastructure/logger.js";
import { ms } from "../units/index.js";
import { adapterOf } from "./app-http-handler.js";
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
 * `createAppHttpHandler` on a `node:http` server (#1617). `close()` — and `SIGTERM` / `SIGINT`, once — runs the drain in its
 * order: `/readyz` is `503` at once, the connections stay open for `preStopDrainDelay` (the balancer is still taking the
 * pod out), then the server stops listening and closes the idle connections, the requests in flight and every `settled()` are
 * awaited (what `preStopDrainDelay` left of `drainTimeout`, then the connections left are closed), and last `app.close(options)` runs with the
 * whole of its own timeout — nothing of it is spent on the drain.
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
  const handled = options.handleSignals ?? true;
  let stopping: Promise<void> | undefined;

  const stop = (close: CloseOptions | undefined): Promise<void> => {
    stopping ??= (async () => {
      for (const signal of SIGNALS) process.off(signal, onSignal);
      adapter.begin();
      await adapter.waitPreStop();
      const done = closed(server);
      const sweep = sweepingIdle(server, clock);
      try {
        server.closeIdleConnections();
        if (!(await adapter.waitIdle())) server.closeAllConnections();
        await done;
      } finally {
        sweep.abort();
        await app.close(close);
      }
    })();
    return stopping;
  };

  function onSignal(): void {
    exitingWith(stop(undefined), log);
  }
  if (handled) for (const signal of SIGNALS) process.once(signal, onSignal);

  return { port, url: `http://localhost:${String(port)}`, close: stop };
}
