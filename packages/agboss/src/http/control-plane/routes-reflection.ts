import type { AnomalyBucketKind } from "../../infrastructure/reflection-rollup-types.js";
import type { ReflectionWindowRequest } from "../../reflection/service.js";
import { days } from "../../units/index.js";
import { INSTANT_FORM, instantOf } from "./instant.js";
import { queryOf, type QuerySpec } from "./query.js";
import { ControlPlaneRefusal } from "./refusal.js";
import { pathValue, type ReadRoute, type RouteContext } from "./route-types.js";
import { requireCapability, scopeOf, tenantOf } from "./scope.js";

/**
 * The reflection routes of `/control/v1` (#1664): what the application's runs add up to, read from its counters at no model
 * cost. Reads of the caller's tenants; the totals of every tenant are an `admin`'s. Names, codes and numbers by default; a
 * masked input/output preview is returned only when `showText=true`, wrapped as `{ untrusted: true, origin: "production-trace" }`.
 */

const invalid = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.query-invalid", message);

/** How far back a read goes that names no `since`. */
const DEFAULT_WINDOW = days(7);
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const SLICE = ["workflow", "buildId", "experimentId", "variantId"] as const;

const HOTSPOTS = {
  texts: SLICE,
  flags: ["includeCanaries"],
  own: ["tenantId", "since", "until"],
} as const satisfies QuerySpec;

const SUMMARY = {
  ...HOTSPOTS,
  own: [...HOTSPOTS.own, "allTenants"],
} as const satisfies QuerySpec;

const ANOMALIES = {
  texts: ["workflow"],
  numbers: ["limit"],
  own: ["tenantId", "since", "bucket"],
} as const satisfies QuerySpec;

/** The kinds of sample: every one of the type, so a new kind is one the route knows. */
const KINDS: ReadonlySet<string> = new Set(
  Object.keys({
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    "judge-human-disagreement": true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    "negative-feedback": true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    "tool-approval-intervention": true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    "tool-spin": true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    "cycle-saturation": true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    "incident-or-abandoned-pause": true,
  } satisfies Record<AnomalyBucketKind, true>),
);

/** The instant the query names as `name`, in epoch milliseconds. */
function instantIn({ query }: RouteContext, name: string): number | undefined {
  const text = query.get(name);
  if (text === null) return undefined;
  const at = instantOf(text);
  if (at === undefined) throw invalid(`${name} is ${INSTANT_FORM}`);
  return at.getTime();
}

const sinceOf = (context: RouteContext): number =>
  instantIn(context, "since") ?? context.clock.now().getTime() - DEFAULT_WINDOW;

/** The window and the slice of a summary: the last 7 days of the primary runs unless the query says more. */
function windowOf(context: RouteContext, spec: QuerySpec): ReflectionWindowRequest {
  const { includeCanaries, ...slice } = queryOf(context.query, spec);
  const sinceMs = sinceOf(context);
  const untilMs = instantIn(context, "until");
  if (untilMs !== undefined && untilMs <= sinceMs) throw invalid("until is after since");
  return {
    ...slice,
    sinceMs,
    ...(untilMs === undefined ? {} : { untilMs }),
    ...(includeCanaries === undefined
      ? {}
      : { scope: includeCanaries === true ? "include-canaries" : "primary" }),
  };
}

function summary(context: RouteContext): Promise<unknown> {
  const asked = windowOf(context, SUMMARY);
  const scope = scopeOf(context);
  if ("allTenants" in scope) requireCapability(context, "admin");
  return context.app.reflection.summarize({ ...asked, ...scope });
}

function hotspots(context: RouteContext): Promise<unknown> {
  const asked = windowOf(context, HOTSPOTS);
  return context.app.reflection.detectHotspots({ ...asked, tenantId: tenantOf(context) });
}

function bucketKindOf({ query }: RouteContext): { readonly bucketKind?: AnomalyBucketKind } {
  const bucket = query.get("bucket");
  if (bucket === null) return {};
  if (!KINDS.has(bucket)) throw invalid(`bucket is one of ${[...KINDS].join(", ")}`);
  return { bucketKind: bucket as AnomalyBucketKind };
}

function anomalies(context: RouteContext): Promise<unknown> {
  const { limit = DEFAULT_LIMIT, ...asked } = queryOf(context.query, ANOMALIES) as {
    readonly limit?: number;
    readonly workflow?: string;
  };
  if (limit < 1 || limit > MAX_LIMIT)
    throw invalid(`limit is a whole number from 1 to ${String(MAX_LIMIT)}`);
  return context.app.reflection.listAnomalies({
    ...asked,
    ...bucketKindOf(context),
    tenantId: tenantOf(context),
    sinceMs: sinceOf(context),
    limit,
  });
}

async function sample(context: RouteContext): Promise<unknown> {
  const { showText } = queryOf(context.query, { flags: ["showText"], own: ["tenantId"] });
  const found = await context.app.reflection.getSample({
    tenantId: tenantOf(context),
    executionId: pathValue(context, "executionId"),
    ...(showText === true ? { showText: true } : {}),
  });
  if (found === undefined)
    throw new ControlPlaneRefusal(404, "records.not-found", "no sample of this execution is kept");
  return found;
}

export const REFLECTION_ROUTES: readonly ReadRoute[] = [
  { method: "GET", path: "/reflections/summary", capability: "read", handle: summary },
  { method: "GET", path: "/reflections/hotspots", capability: "read", handle: hotspots },
  { method: "GET", path: "/reflections/anomalies", capability: "read", handle: anomalies },
  { method: "GET", path: "/reflections/samples/:executionId", capability: "read", handle: sample },
];
