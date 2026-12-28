import type { IncomingMessage, ServerResponse } from "node:http";
import type { Clock } from "../../infrastructure/clock.js";
import type { AnyTenantApp } from "../../app/types.js";
import type { ControlPlaneScoringLimits } from "./options.js";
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
  /** What a scoring may spend. */
  readonly scoringLimits: ControlPlaneScoringLimits;
  /** The application's time: what a stalled stream is let go on. */
  readonly clock: Clock;
  /** Records validated target fields as a change is parsed, so refused requests still audit them. */
  readonly noteTarget?: (target: ChangeTarget) => void;
}

interface RoutePlace {
  readonly path: string;
  readonly capability: ControlPlaneCapability;
}

/**
 * A read (#1626): its path (`:name` is one segment), the capability it asks for, and its handler. A handler returns the data
 * to answer `200` with, or `undefined` when it answered itself (a stream).
 */
export interface ReadRoute extends RoutePlace {
  readonly method: "GET";
  readonly handle: (context: RouteContext) => Promise<unknown>;
}

/** The ids of what a change is about, as its audit entries name it: never a body, a reason or a pause's id. Of a list, the first ones. */
export type ChangeTarget = Readonly<Record<string, string | boolean | number | readonly string[]>>;

/** What a change reports of itself: a status or a count, never a value of a run. */
export type ChangeResult = Readonly<Record<string, string | number>>;

/** A change read and checked whole, before anything of it runs. */
export interface Change {
  /** The tenant the request names; absent when it names none: the application's own gate decides, no route makes one up. */
  readonly tenantId?: string;
  readonly target: ChangeTarget;
  /** What an erasure forgets, by its kind: the audit names it by a pseudonym. */
  readonly forgets?: { readonly kind: string; readonly key: string };
  /** The persons a pause was assigned to when an override passed them over: the audit names each by a pseudonym. */
  readonly bypasses?: readonly string[];
  readonly isDryRun?: boolean;
  /** What became of it, for the outcome's audit entry (an erasure's status, how many of a bulk changed); none before it ran. */
  readonly result?: () => ChangeResult;
  /** Asks the application; like a read's handler, `undefined` when it answered itself. */
  readonly run: () => Promise<unknown>;
}

/** A change (#1626): `plan` reads and refuses, and only the `Change` it answers asks the application to change anything. */
export interface ChangeRoute extends RoutePlace {
  readonly method: "POST";
  /** Its name in the audit log (`pauses.answer`). */
  readonly action: string;
  /** An erasure's route: its audit entries never name the actor. */
  readonly isErasure?: true;
  /** It writes nothing in the application (an export, audited like a change): its failure has changed nothing. */
  readonly isReadOnly?: true;
  /** What stops a runaway execution: it runs even when its audit entry cannot be written, and the answer says so. */
  readonly isEmergency?: true;
  readonly plan: (context: RouteContext) => Promise<Change>;
}

/** One route of the table. */
export type Route = ReadRoute | ChangeRoute;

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
      // Stryker disable next-line StringLiteral: pattern.length === parts.length guarantees parts[index] is defined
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
