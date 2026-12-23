import type { IncomingMessage, ServerResponse } from "node:http";
import type { AnyTenantApp } from "../../app/types.js";
import type { ControlPlaneCapability, ControlPlanePrincipal } from "./types.js";

/** What a route's handler is given: the application, the verified caller, the path's and the query's values. */
export interface RouteContext {
  readonly app: AnyTenantApp;
  readonly principal: ControlPlanePrincipal;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
}

/**
 * One route of the table (#1626): its method, its path (`:name` is one segment), the capability it asks for, and its
 * handler. A handler returns the data to answer `200` with, or `undefined` when it answered itself (a stream).
 */
export interface Route {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly capability: ControlPlaneCapability;
  readonly handle: (context: RouteContext) => Promise<unknown>;
}

/** The value of the path's `:name`; a route that asks for a name its path does not have is a defect. */
export function pathValue(context: RouteContext, name: string): string {
  const value = context.params[name];
  if (value === undefined) throw new TypeError(`the route has no :${name}`);
  return value;
}

/** The route of a request and the values of its path; `undefined` for a path no route has. */
export function matched(
  routes: readonly Route[],
  path: string,
):
  | { readonly candidates: readonly Route[]; readonly params: Readonly<Record<string, string>> }
  | undefined {
  const parts = path.split("/");
  for (const route of routes) {
    const pattern = route.path.split("/");
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const fits = pattern.every((segment, index) => {
      const part = parts[index] ?? "";
      if (!segment.startsWith(":")) return segment === part;
      params[segment.slice(1)] = part;
      return part !== "";
    });
    if (fits) return { candidates: routes.filter((other) => other.path === route.path), params };
  }
  return undefined;
}
