import type { IncomingMessage, ServerResponse } from "node:http";
import type { Clock } from "../../infrastructure/clock.js";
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
  /** The largest request body read, in bytes. */
  readonly maxBody: number;
  /** The application's time: what a stalled stream is let go on. */
  readonly clock: Clock;
}

/**
 * One route of the table (#1626): its method, its path (`:name` is one segment), the capability it asks for, and its
 * handler. A handler returns the data to answer `200` with, or `undefined` when it answered itself (a stream).
 */
export interface Route {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly capability: ControlPlaneCapability;
  /** A change: its name in the audit log (`pauses.answer`). A route without one writes nothing. */
  readonly audit?: string;
  /** An erasure's route: its audit entry never names the actor. */
  readonly isErasure?: true;
  readonly handle: (context: RouteContext) => Promise<unknown>;
}

/** The value of the path's `:name`; a route that asks for a name its path does not have is a defect. */
export function pathValue(context: RouteContext, name: string): string {
  const value = context.params[name];
  if (value === undefined) throw new TypeError(`the route has no :${name}`);
  return value;
}

/** The routes of a request's path — those of its most specific pattern — and the values of the path's names; `undefined` for a path no route has. */
export function matched(
  routes: readonly Route[],
  path: string,
):
  | { readonly candidates: readonly Route[]; readonly params: Readonly<Record<string, string>> }
  | undefined {
  const parts = path.split("/");
  let best: { pattern: string; literals: number; params: Record<string, string> } | undefined;
  for (const route of routes) {
    const pattern = route.path.split("/");
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let literals = 0;
    const fits = pattern.every((segment, index) => {
      const part = parts[index] ?? "";
      if (!segment.startsWith(":")) {
        literals += 1;
        return segment === part;
      }
      params[segment.slice(1)] = part;
      return part !== "";
    });
    if (fits && (best === undefined || literals > best.literals))
      best = { pattern: route.path, literals, params };
  }
  if (best === undefined) return undefined;
  const { pattern, params } = best;
  return { candidates: routes.filter((route) => route.path === pattern), params };
}
