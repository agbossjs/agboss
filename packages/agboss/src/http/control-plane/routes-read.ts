import type { PausesQuery } from "../../app/types.js";
import type { ExecutionsQuery } from "../../app/executions-query.js";
import { withoutReports } from "../../infrastructure/execution-history-owed.js";
import {
  ExecutionHistoryRepository,
  type ExecutionHistoryRecord,
} from "../../infrastructure/execution-history.repository.js";
import type { ListHeldQuery } from "../../app/hold-types.js";
import { DEFAULT_EXPECTATION_WINDOW_MS } from "../../describe/expected-bounds.js";
import { ApplicationContext } from "../../flow/context/application-context.js";
import { writeExecutionSse } from "../execution-sse.js";
import { compactExecutionOf } from "./compact-execution.js";
import { queryOf } from "./query.js";
import { ControlPlaneRefusal } from "./refusal.js";
import { pathValue, type Route, type RouteContext } from "./route-types.js";
import {
  requireAllTenants,
  requireCapability,
  requireKeptRecords,
  scopeOf,
  tenantOf,
} from "./scope.js";

/** The read routes of `/control/v1` (#1626): what a `viewer` may do. Each one is scoped to the caller's tenants. */

const notFound = (code: string, message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(404, code, message);

const PAUSES = {
  texts: ["target", "channel", "assignee", "externalRef", "expiringBefore", "cursor", "pauseId"],
  numbers: ["limit"],
  flags: ["includePauseIds"],
  lists: ["status"],
  own: ["tenantId", "allTenants"],
} as const;

/** A pause's id is the right to answer it: asked for, or searched by, it needs the capability. */
async function pauses(context: RouteContext): Promise<unknown> {
  const asked = queryOf(context.query, PAUSES);
  if (asked.includePauseIds === true || asked.pauseId !== undefined)
    requireCapability(context, "pause:capability");
  return context.app.listPauses({ ...(asked as PausesQuery), ...scopeOf(context) });
}

const EXECUTIONS = {
  texts: ["workflow", "threadId", "startedAfter", "startedBefore", "cursor"],
  numbers: ["limit"],
  flags: ["compact"],
  lists: ["status"],
  own: ["tenantId", "allTenants"],
} as const;

const asItems = (items: readonly ExecutionHistoryRecord[], compact: unknown) =>
  compact === true ? items.map(compactExecutionOf) : items;

async function executions(context: RouteContext): Promise<unknown> {
  const { compact, threadId, ...asked } = queryOf(context.query, EXECUTIONS);
  const all = context.query.get("allTenants");
  if (threadId !== undefined) {
    if ((all !== null && all !== "false") || Object.keys(asked).length > 0)
      throw new ControlPlaneRefusal(400, "control.query-invalid", "threadId takes only tenantId");
    const tenantId = tenantOf(context);
    requireKeptRecords(context);
    const history = context.app.resolve(ExecutionHistoryRepository);
    const found = await history.findAllByTenantIdAndThreadId(tenantId, threadId as string);
    return { items: asItems(found.map(withoutReports), compact) };
  }
  const scope = scopeOf(context);
  requireKeptRecords(context);
  const page = await context.app.listExecutions({ ...(asked as ExecutionsQuery), ...scope });
  return { ...page, items: asItems(page.items, compact) };
}

const STATS = {
  texts: ["window", "build", "profile"],
  numbers: ["maxSamples"],
  own: ["tenantId", "allTenants"],
} as const;

/**
 * The figures of the executions that ended on this instance, which it remembers itself: with them which instance it is, since when
 * it runs and the period read, so that nobody takes them for the cluster's. None at all, where no records are kept, is no answer.
 */
async function stats(context: RouteContext): Promise<unknown> {
  const { window, ...asked } = queryOf(context.query, STATS);
  const scope = scopeOf(context);
  const windowMs = window === undefined ? undefined : windowOf(window as string);
  const to = context.clock.now();
  const figures = await context.app.executionExpectations({
    ...asked,
    ...(windowMs === undefined ? {} : { windowMs }),
    ...("tenantId" in scope ? { tenantId: scope.tenantId } : {}),
  });
  if (figures.length === 0) requireKeptRecords(context);
  const { instanceId, startedAt } = context.app.resolve(ApplicationContext);
  const from = Math.max(0, to.getTime() - (windowMs ?? DEFAULT_EXPECTATION_WINDOW_MS));
  return { instanceId, startedAt, window: { from: new Date(from), to }, stats: figures };
}

const DURATION = /^(\d{1,9})(ms|s|m|h|d)$/u;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `?window=7d`: a whole number and one of ms, s, m, h, d. */
function windowOf(text: string): number {
  const match = DURATION.exec(text);
  if (match === null)
    throw new ControlPlaneRefusal(
      400,
      "control.query-invalid",
      "window is a number and ms, s, m, h or d",
    );
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}

const OUTBOUND = { numbers: ["limit"], texts: ["after"], own: ["tenantId"] } as const;

async function pendingOutbound(context: RouteContext): Promise<unknown> {
  const asked = queryOf(context.query, OUTBOUND);
  return context.app.pendingOutboundCallsOf({ ...asked, tenantId: tenantOf(context) });
}

/** The kept execution of the tenant, or `404`: another tenant's is none. */
async function recordOf(context: RouteContext): Promise<ExecutionHistoryRecord> {
  queryOf(context.query, { own: ["tenantId"] });
  const tenantId = tenantOf(context);
  requireKeptRecords(context);
  const record = await context.app.getExecution(pathValue(context, "id"), { tenantId });
  if (record === undefined) throw notFound("records.not-found", "no kept execution has this id");
  return record;
}

const treeOf = (context: RouteContext): { tenantId: string; rootExecutionId: string } => {
  queryOf(context.query, { own: ["tenantId"] });
  return { tenantId: tenantOf(context), rootExecutionId: pathValue(context, "id") };
};

const HOLDS = {
  texts: ["executionId", "threadId", "reason", "heldByBuildId", "cursor"],
  numbers: ["limit"],
  own: ["tenantId", "allTenants"],
} as const;

const STREAM = { numbers: ["afterSequence"], own: ["tenantId"] } as const;

/** The execution's stream as server-sent events: another tenant's execution is `404`, the cursor `Last-Event-ID` or `afterSequence`. */
async function stream(context: RouteContext): Promise<undefined> {
  const cursor = queryOf(context.query, STREAM);
  await writeExecutionSse(context.app, pathValue(context, "id"), context.req, context.res, {
    tenantId: tenantOf(context),
    view: "operator",
    ...cursor,
  });
  return undefined;
}

/** The read routes, the static paths before the ones with a name in them. */
export const READ_ROUTES: readonly Route[] = [
  {
    method: "GET",
    path: "/health",
    capability: "read",
    handle: async (context: RouteContext): Promise<unknown> => {
      queryOf(context.query, { own: ["probe"] });
      const probe = context.query.get("probe") ?? "readiness";
      if (probe !== "readiness" && probe !== "liveness")
        throw new ControlPlaneRefusal(
          400,
          "control.query-invalid",
          "probe is readiness or liveness",
        );
      return probe === "liveness" ? context.app.checkLiveness() : context.app.checkReadiness();
    },
  },
  { method: "GET", path: "/pauses", capability: "read", handle: pauses },
  {
    method: "GET",
    path: "/threads/:threadId/history",
    capability: "read",
    handle: (context: RouteContext): Promise<unknown> => {
      queryOf(context.query, { own: ["tenantId"] });
      return context.app.getStatusHistory(pathValue(context, "threadId"), {
        tenantId: tenantOf(context),
      });
    },
  },
  {
    method: "GET",
    path: "/holds",
    capability: "read",
    handle: (context: RouteContext): Promise<unknown> =>
      context.app.listHeld({
        ...(queryOf(context.query, HOLDS) as ListHeldQuery),
        ...scopeOf(context),
      }),
  },
  { method: "GET", path: "/executions", capability: "read", handle: executions },
  { method: "GET", path: "/executions/stats", capability: "read", handle: stats },
  {
    method: "GET",
    path: "/executions/pending-outbound",
    capability: "read",
    handle: pendingOutbound,
  },
  { method: "GET", path: "/executions/:id", capability: "read", handle: recordOf },
  {
    method: "GET",
    path: "/executions/:id/audit",
    capability: "read",
    handle: (context: RouteContext): Promise<unknown> => context.app.auditLogOf(treeOf(context)),
  },
  {
    method: "GET",
    path: "/executions/:id/outbound",
    capability: "read",
    handle: (context: RouteContext): Promise<unknown> =>
      context.app.outboundCallsOf(treeOf(context)),
  },
  { method: "GET", path: "/executions/:id/stream", capability: "read", handle: stream },
  {
    method: "GET",
    path: "/snapshots",
    capability: "read",
    handle: (context: RouteContext): Promise<unknown> => {
      queryOf(context.query, {});
      requireAllTenants(context);
      return context.app.exportLiveSnapshots();
    },
  },
];
