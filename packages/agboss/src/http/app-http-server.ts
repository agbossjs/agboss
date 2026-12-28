import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { App, CloseOptions } from "../app/types.js";
import { Clock, keepingAlive } from "../infrastructure/clock.js";
import { frameworkLogOf, Logger } from "../infrastructure/logger.js";
import { seconds } from "../units/index.js";
import { Connections } from "./app-http-connections.js";
import { adapterOf, type AppHttpAdapter } from "./app-http-handler.js";
import type { RunningAppHttpServer, ServeAppHttpOptions } from "./app-http-types.js";

const SIGNALS = ["SIGTERM", "SIGINT"] as const;
const listening = (server: Server, port: number, host: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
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

/** The exit code of a stop a signal began: `0`, or `1` when it failed (and a line of the log) or `drainTimeout` cut the drain short. */
function exitingWith(stopped: Promise<StopEnd>, log: Log): void {
  stopped.then(
    ({ isCutShort }) => {
      process.exitCode = isCutShort ? 1 : 0;
    },
    (error: unknown) => {
      const what = error instanceof Error ? error.name : typeof error;
      log.error("http.close-failed", `the application did not close cleanly: ${what}`);
      process.exitCode = 1;
    },
  );
}

/**
 * The HTTP part of a stop, `drainTimeout` at most or until `cut` aborts: no new connection, no request after the ones a
 * connection is on, then what is in flight — an answer until its last byte has left — and what the mounts still do. A connection that never
 * sent a request, or is still sending one, is closed after the wait, and the wait is asked once more: a request may have been
 * taken between the two. Resolves with whether all of it ended by itself.
 */
async function drained(
  connections: Connections,
  adapter: AppHttpAdapter,
  cut: AbortSignal,
): Promise<boolean> {
  adapter.begin();
  await adapter.waitPreStop(cut);
  const deadline = adapter.deadline();
  // Stryker disable next-line ObjectLiteral: internal AbortSignal aborts at most once
  cut.addEventListener("abort", deadline.cut, {
    // Stryker disable next-line BooleanLiteral: internal AbortSignal aborts at most once
    once: true,
  });
  if (cut.aborted) deadline.cut();
  adapter.closeConnections();
  const closed = connections.close();
  // only now: a client that comes back at once is refused by this instance, and taken by another
  adapter.closeStreams();
  try {
    await adapter.waitIdle(deadline);
    connections.closeUnasked();
    return await adapter.waitIdle(deadline);
  } finally {
    connections.cut();
    await closed;
    deadline.cut();
  }
}

/** How a stop ended: whether `drainTimeout` passed with work of the drain still going on. */
interface StopEnd {
  readonly isCutShort: boolean;
}

interface Stopper {
  stop(options: CloseOptions | undefined): Promise<StopEnd>;
  /** Cuts the drain, and has `app.close` interrupt the running steps at once and hand them over. */
  interrupt(): void;
}

const INTERRUPTING: CloseOptions = { timeout: seconds(0) };

/** The stop of a server, begun once however often it is asked for: the drain, then `app.close`, whatever became of the drain. */
function stopperOf(
  app: Pick<App, "close">,
  { drain, ended }: { drain: (cut: AbortSignal) => Promise<boolean>; ended: () => void },
): Stopper {
  const cut = new AbortController();
  let isClosing = false;
  let stopping: Promise<StopEnd> | undefined;
  return {
    stop(options) {
      // the waits of the drain are on the clock, whose timers let a process exit: with no other handle it would, before `app.close`
      stopping ??= keepingAlive(async () => {
        // Stryker disable next-line BooleanLiteral: isWhole is unconditionally assigned by await drain() before it is read
        let isWhole = false;
        try {
          isWhole = await drain(cut.signal);
        } finally {
          isClosing = true;
          try {
            await app.close(cut.signal.aborted ? INTERRUPTING : options);
          } finally {
            ended();
          }
        }
        // a second signal asked for the cut
        return { isCutShort: !isWhole && !cut.signal.aborted };
      });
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
  const connections = new Connections(server);
  await listening(server, options.port ?? 8080, options.host ?? "0.0.0.0");
  port = (server.address() as AddressInfo).port;
  let release: () => void = () => undefined;
  const stopper = stopperOf(app, {
    drain: (cut) => drained(connections, adapter, cut),
    ended: () => {
      release();
    },
  });
  if (options.handleSignals ?? true) release = handlingSignals(stopper, log);
  let closing: Promise<void> | undefined;
  return {
    port,
    url: `http://localhost:${String(port)}`,
    close: (given) => (closing ??= stopper.stop(given).then(() => undefined)),
  };
}
