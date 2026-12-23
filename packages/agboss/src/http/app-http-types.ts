import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { CloseOptions } from "../app/types.js";
import type { Class } from "../components/injection.js";
import type { Bytes, Milliseconds } from "../units/index.js";

/** What a raw-body `@Channel` webhook listener is given (#1617): the request with its body read. */
export interface RawBodyWebhookRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  /** The body as UTF-8 text. */
  readonly body: string;
  /** The body byte for byte as it was sent: what a signature is computed over — a text loses the bytes that are not UTF-8. */
  readonly rawBody: Uint8Array;
}

/** What a raw-body webhook listener answers. */
export interface RawBodyWebhookResponse {
  readonly status: number;
  readonly body?: string | undefined;
  readonly contentType?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/**
 * A node handler: the shape of `a2aHttpListener`, `mcpHttpListener` and `http.createServer`'s own. What it returns is not read,
 * but it may be async: a rejection is answered as a throw is (`500`, `onError`), and the drain waits for the promise.
 */
export type NodeHttpHandler = (req: IncomingMessage, res: ServerResponse) => unknown;

/** A webhook listener that is given the request with its body read: what a signature is checked against. */
export interface RawBodyWebhookListener {
  readonly kind: "raw-body";
  readonly handle: (request: RawBodyWebhookRequest) => Promise<RawBodyWebhookResponse>;
  /** The most the adapter reads; default `megabytes(1)`. Over it the answer is `413` and `handle` is not called. */
  readonly maxBodyBytes?: Bytes;
  readonly settled?: () => Promise<void>;
}

/** A webhook listener that is given node's request and response as they are, its body unread. */
export interface NodeHttpWebhookListener {
  readonly kind: "node-http";
  readonly handle: NodeHttpHandler;
  readonly settled?: () => Promise<void>;
}

/**
 * A webhook listener of a `@Channel` (`@agboss/slack`, `@agboss/github`, `@agboss/telegram`), by the `kind` it says; one that
 * says none is a `ConfigError.Option` when the adapter is made. `settled()` resolves when what the listener accepted in the
 * background is done: the drain awaits it before the application closes.
 */
export type HttpWebhookListener = RawBodyWebhookListener | NodeHttpWebhookListener;

/** An `@A2AEndpoint` or an `@McpEndpoint` listed in `@Application({ endpoints })`, served at `base`. */
export interface HttpEndpointMount {
  readonly endpoint: Class;
  /** The path it is served at (`"/a2a"`, `"/mcp"`). */
  readonly base: string;
  readonly authenticator?: Class;
  readonly allowAnonymous?: boolean;
  readonly maxBodySize?: Bytes;
}

/** A webhook at the path `path` (exactly). */
export interface HttpWebhookMount {
  readonly path: string;
  readonly listener: HttpWebhookListener;
}

/** Any other node handler, for every path under `pathPrefix`. */
export interface HttpRouteMount {
  readonly pathPrefix: string;
  readonly handler: NodeHttpHandler;
  readonly settled?: () => Promise<void>;
}

/** The seam of the remote control plane (#1626, `/control/v1`): a listener mounted under `base`. */
export interface ControlPlaneHttpMount {
  /** Default `"/control/v1"`. */
  readonly base?: string;
  readonly listener: {
    readonly handler: NodeHttpHandler;
    readonly settled?: () => Promise<void>;
  };
}

/** What `createAppHttpHandler`, `createAppFetchHandler` and `serveAppHttp` take. */
export interface AppHttpOptions {
  /** Where callers reach the server, an absolute URL without a path: what an A2A card and a signed mesh peer name. */
  readonly publicUrl?: string | (() => string);
  /** Default `["/livez", "/health/live"]`. */
  readonly livenessPaths?: readonly string[];
  /** Default `["/readyz", "/health/ready"]`. */
  readonly readinessPaths?: readonly string[];
  /** Default `false`: `/readyz` is `503` while the instance is busy (every step slot taken), for the load balancer's backpressure. */
  readonly readyWhenBusy?: boolean;
  /**
   * A path that answers (`GET`, `HEAD`) with the whole health report — components, reasons — where the probes answer the verdict
   * alone (`status`, `isAlive`, `isBusy`, `isReady`). Absent = none: the details are the host's to expose, on a path only it can reach.
   */
  readonly detailedHealthPath?: string;
  readonly endpoints?: readonly HttpEndpointMount[];
  readonly webhooks?: readonly HttpWebhookMount[];
  readonly routes?: readonly HttpRouteMount[];
  readonly controlPlane?: ControlPlaneHttpMount;
  /** How long to wait after `/readyz` flips to `503` before the connections are closed; default none. Part of `drainTimeout`. */
  readonly preStopDrainDelay?: Milliseconds;
  /**
   * How long the HTTP part of a stop takes at most — `preStopDrainDelay`, the requests in flight and every `settled()` together;
   * default `seconds(10)`. What is open then (an SSE stream, a blocking call) is cut, so `app.close` begins in time with its own
   * whole timeout: the platform's grace period is at least the two together, and `agboss deploy` is told it (`--drain-timeout`).
   */
  readonly drainTimeout?: Milliseconds;
  /**
   * Told of what the adapter could not serve, and of a probe that answers `503` for an unhealthy component, once until what is
   * unhealthy changes: then the error is the whole health report
   * (`error.report`), whose reasons may carry raw dependency text (a URL with credentials, control characters) — the host's to keep out of its logs.
   */
  readonly onError?: (error: unknown, req: IncomingMessage) => void;
}

/** The adapter as a node listener and a fetch function, with its drain. */
export interface AppHttpHandler {
  readonly listener: (req: IncomingMessage, res: ServerResponse) => void;
  readonly fetch: (request: Request) => Promise<Response>;
  /**
   * Flips `/readyz` to `503` at once, waits `preStopDrainDelay`, then waits for every request in flight and every `settled()`
   * of a mount, all of it at most `drainTimeout`: what is still open then is left to its caller.
   */
  drain(): Promise<void>;
}

export interface ServeAppHttpOptions extends AppHttpOptions {
  /** Default `8080`; `0` takes a free port. */
  readonly port?: number;
  /** Default `"0.0.0.0"`. */
  readonly host?: string;
  /** Default `true`: the first `SIGTERM` or `SIGINT` runs `close()`, and the process exits `0` after it; a second one cuts the drain and interrupts the running steps at once. */
  readonly handleSignals?: boolean;
}

export interface RunningAppHttpServer {
  readonly port: number;
  readonly url: string;
  /** `/readyz` → `503`, the idle connections closed, the requests in flight and every `settled()` awaited (at most `drainTimeout`), every connection closed, then `app.close(options)`. */
  close(options?: CloseOptions): Promise<void>;
}
