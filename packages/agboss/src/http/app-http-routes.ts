import type { App } from "../app/types.js";
import { checkedMounts, PathKind, type PathMount } from "./app-http-paths.js";
import { endpointListenerOf } from "./app-http-endpoints.js";
import type {
  AppHttpOptions,
  HttpWebhookListener,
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

/** A webhook listener in one of its two shapes: a raw-body one names `maxBodyBytes`, or takes one parameter. */
function webhookTargetOf(listener: HttpWebhookListener): Target {
  const { handler } = listener;
  if ("maxBodyBytes" in listener || handler.length < 2)
    return {
      kind: "raw",
      handler: handler as (request: RawBodyWebhookRequest) => Promise<RawBodyWebhookResponse>,
      maxBodyBytes: "maxBodyBytes" in listener ? listener.maxBodyBytes : undefined,
    };
  return { kind: "node", handler: handler as NodeHttpHandler };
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
      target: { kind: "node", handler: endpointListenerOf(app, mount, hosted) } as const,
    })),
    ...(options.webhooks ?? []).map((mount, at) => ({
      kind: PathKind.Exact,
      path: mount.path,
      label: `webhooks[${String(at)}].path`,
      target: webhookTargetOf(mount.listener),
      settled: mount.listener.settled,
    })),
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
            target: { kind: "node", handler: options.controlPlane.listener.handler } as const,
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
