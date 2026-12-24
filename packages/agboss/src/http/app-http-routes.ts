import type { App } from "../app/types.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { checkedMounts, PathKind, type PathMount } from "./app-http-paths.js";
import { endpointListenerOf } from "./app-http-endpoints.js";
import type {
  AppHttpOptions,
  HttpWebhookListener,
  HttpWebhookMount,
  NodeHttpHandler,
  RawBodyWebhookRequest,
  RawBodyWebhookResponse,
} from "./app-http-types.js";

export const LIVENESS = ["/livez", "/health/live"] as const;
export const READINESS = ["/readyz", "/health/ready"] as const;
export const CONTROL_PLANE_BASE = "/control/v1";

/** What answers a path. */
export type Target =
  | { readonly kind: "liveness" }
  | { readonly kind: "readiness" }
  | { readonly kind: "detail" }
  | { readonly kind: "node"; readonly handler: NodeHttpHandler }
  | {
      readonly kind: "raw";
      readonly handler: (request: RawBodyWebhookRequest) => Promise<RawBodyWebhookResponse>;
      readonly maxBodyBytes: number | undefined;
    };

export interface RouteTable {
  /** What serves `pathname`, or `undefined`: an exact mount first, then the longest prefix. */
  find(pathname: string): Target | undefined;
  /** The `settled()` of every mount that has one. */
  readonly settled: readonly (() => Promise<void>)[];
}

interface Entry extends PathMount {
  readonly target: Target;
  readonly settled?: (() => Promise<void>) | undefined;
}

const refused = (message: string): ConfigError.Option =>
  new ConfigError.Option({
    message: `[http.webhook-listener-invalid] ${message} — nothing was listened on`,
  });

/**
 * What a webhook listener answers with, by the `kind` it says: a listener with none (a bare function, one written in plain
 * JavaScript) is refused here, since a wrong guess gives a signature check no raw body.
 */
function webhookTargetOf(listener: HttpWebhookListener, label: string): Target {
  // checked though typed: a JavaScript host, or a channel of another version, gives anything
  const given = listener as Partial<HttpWebhookListener> | undefined;
  if (given?.kind !== "raw-body" && given?.kind !== "node-http")
    throw refused(
      `${label}.listener says no kind: { kind: "raw-body", handle: (request) => response } gets the body read, for a signature; { kind: "node-http", handle: (req, res) => … } gets the request itself`,
    );
  if (typeof given.handle !== "function")
    throw refused(`${label}.listener has no handle, the function its kind calls`);
  if (given.settled !== undefined && typeof given.settled !== "function")
    throw refused(
      `${label}.listener.settled is no function: it is asked, as the server stops, for a promise of the work left`,
    );
  return listener.kind === "raw-body"
    ? {
        kind: "raw",
        handler: (request) => listener.handle(request),
        maxBodyBytes: listener.maxBodyBytes,
      }
    : { kind: "node", handler: (req, res) => listener.handle(req, res) };
}

function webhookEntry({ path, listener }: HttpWebhookMount, at: number): Entry {
  const label = `webhooks[${String(at)}]`;
  return {
    kind: PathKind.Exact,
    path,
    label: `${label}.path`,
    target: webhookTargetOf(listener, label),
    settled: listener.settled === undefined ? undefined : async () => listener.settled?.(),
  };
}

const detailEntries = (options: AppHttpOptions): Entry[] =>
  options.detailedHealthPath === undefined
    ? []
    : [
        {
          kind: PathKind.Exact,
          path: options.detailedHealthPath,
          label: "detailedHealthPath",
          target: { kind: "detail" },
        },
      ];

function entriesOf<TApp>(app: App<TApp>, options: AppHttpOptions): Entry[] {
  const probe = (kind: "liveness" | "readiness", paths: readonly string[], name: string): Entry[] =>
    paths.map((path, at) => ({
      kind: PathKind.Exact,
      path,
      label: `${name}[${String(at)}]`,
      target: { kind },
    }));
  const hosted = { publicUrl: options.publicUrl, onError: options.onError };
  return [
    ...probe("liveness", options.livenessPaths ?? LIVENESS, "livenessPaths"),
    ...probe("readiness", options.readinessPaths ?? READINESS, "readinessPaths"),
    ...detailEntries(options),
    ...(options.endpoints ?? []).map((mount, at) => ({
      kind: PathKind.Prefix,
      path: mount.base,
      label: `endpoints[${String(at)}].base`,
      target: {
        kind: "node",
        handler: endpointListenerOf(app, mount, hosted),
      } as const,
    })),
    ...(options.webhooks ?? []).map(webhookEntry),
    ...(options.routes ?? []).map((mount, at) => ({
      kind: PathKind.Prefix,
      path: mount.pathPrefix,
      label: `routes[${String(at)}].pathPrefix`,
      target: { kind: "node", handler: mount.handler } as const,
      settled: mount.settled,
    })),
    ...(options.controlPlane === undefined
      ? []
      : [
          {
            kind: PathKind.Prefix,
            path: options.controlPlane.base ?? CONTROL_PLANE_BASE,
            label: "controlPlane.base",
            target: {
              kind: "node",
              handler: options.controlPlane.listener.handler,
            } as const,
            settled: options.controlPlane.listener.settled,
          },
        ]),
  ];
}

const isUnder = (path: string, prefix: string): boolean =>
  prefix === "/" || path === prefix || path.startsWith(`${prefix}/`);

/** The routes of the options, every path checked and none taken twice (`ConfigError.Option` otherwise). */
export function routeTableOf<TApp>(app: App<TApp>, options: AppHttpOptions): RouteTable {
  const entries = entriesOf(app, options);
  checkedMounts(entries);
  return {
    find: (pathname) =>
      entries.find((entry) => entry.kind === PathKind.Exact && entry.path === pathname)?.target ??
      entries.find((entry) => entry.kind === PathKind.Prefix && isUnder(pathname, entry.path))
        ?.target,
    settled: entries.flatMap((entry) => (entry.settled === undefined ? [] : [entry.settled])),
  };
}
