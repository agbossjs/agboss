import type { ExperimentGateVerdict } from "../../app/experiment-types.js";
import type { ExperimentRecord } from "../../experiments/record.js";
import { ExperimentMode, type ExperimentStatus } from "../../experiments/types.js";
import { ExperimentRepository } from "../../infrastructure/experiment.repository.js";
import { queryOf, type QuerySpec } from "./query.js";
import { reachesAllTenants, reachesTenant } from "./rbac.js";
import { ControlPlaneRefusal } from "./refusal.js";
import { pathValue, type ReadRoute, type RouteContext } from "./route-types.js";
import { requireAllTenants, requireCapability, scopeOf } from "./scope.js";

/**
 * The read routes of `/control/v1/experiments` (#1665, ADR-0048): every role reads experiments within its tenant reach;
 * wildcard (`tenantScope: "*"`) experiments require a caller that reaches every tenant, and foreign or wildcard ids look
 * the same as missing ones (`404 experiment.not-found`).
 */

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const STATUSES: ReadonlySet<string> = new Set(
  Object.keys({
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    active: true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    promoted: true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    aborted: true,
    // Stryker disable next-line BooleanLiteral: Object.keys ignores property values
    completed: true,
  } satisfies Record<ExperimentStatus, true>),
);

const EXIT_CODE_OF: Readonly<Record<ExperimentGateVerdict, 0 | 5 | 8>> = {
  promote: 0,
  rollback: 5,
  hold: 8,
};

const LIST = {
  texts: ["workflow"],
  numbers: ["limit"],
  lists: ["status"],
  own: ["tenantId", "allTenants"],
} as const satisfies QuerySpec;

const invalidQuery = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.query-invalid", message);

/** Fixed 404 matching `answerFor(ExperimentNotFoundError)` so foreign and missing ids cannot be told apart. */
export const experimentNotFound = (): ControlPlaneRefusal =>
  new ControlPlaneRefusal(404, "experiment.not-found", "the application refused the request");

/** Drops hash seed and 1 000-slot ring from list items to keep responses small and hide `salt`. */
const summaryOf = (record: ExperimentRecord): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== "salt" && key !== "slotMap"));

/** Authorizes creating an experiment (`403` for unreachable tenant or missing `admin` on `build-split`/`"*"`). */
export function authorizeExperimentCreate(
  context: RouteContext,
  experiment: Pick<ExperimentRecord, "mode" | "tenantScope">,
): void {
  if (experiment.tenantScope === "*") {
    requireAllTenants(context);
    requireCapability(context, "admin");
  } else if (!reachesTenant(context.principal.allowedTenants, experiment.tenantScope)) {
    throw new ControlPlaneRefusal(
      403,
      "control.tenant-forbidden",
      "the caller may not act in this tenant",
    );
  }
  if (experiment.mode === ExperimentMode.BuildSplit) requireCapability(context, "admin");
}

/** Loads the record alone from `ExperimentRepository` and authorizes before any status, gate, or mutation call. */
export async function findAuthorizedExperiment(
  context: RouteContext,
  experimentId: string,
  forChange: boolean,
): Promise<ExperimentRecord> {
  const experiment = await context.app.resolve(ExperimentRepository).find(experimentId);
  if (experiment === undefined) throw experimentNotFound();
  if (experiment.tenantScope === "*") {
    if (!reachesAllTenants(context.principal.allowedTenants)) throw experimentNotFound();
    if (forChange) requireCapability(context, "admin");
  } else if (!reachesTenant(context.principal.allowedTenants, experiment.tenantScope)) {
    throw experimentNotFound();
  }
  if (forChange && experiment.mode === ExperimentMode.BuildSplit)
    requireCapability(context, "admin");
  return experiment;
}

function statusesOf(raw: unknown): readonly ExperimentStatus[] | undefined {
  if (raw === undefined) return undefined;
  const values = raw as readonly string[];
  for (const value of values)
    if (!STATUSES.has(value)) throw invalidQuery(`status is one of ${[...STATUSES].join(", ")}`);
  return values as readonly ExperimentStatus[];
}

/** Pages through `app.experiments.list` filtering out `"*"` records for tenant-scoped callers so `limit` stays exact. */
async function listScoped(
  context: RouteContext,
  base: {
    readonly workflow?: string;
    readonly statuses?: readonly ExperimentStatus[];
    readonly tenantId?: string;
    readonly limit: number;
  },
): Promise<readonly Record<string, unknown>[]> {
  if (reachesAllTenants(context.principal.allowedTenants))
    return (await context.app.experiments.list(base)).map(summaryOf);
  const collected: Record<string, unknown>[] = [];
  const pageLimit = Math.max(base.limit, 100);
  let after: Pick<ExperimentRecord, "createdAt" | "experimentId"> | undefined;
  while (collected.length < base.limit) {
    const page = await context.app.experiments.list({
      ...base,
      limit: pageLimit,
      ...(after === undefined ? {} : { after }),
    });
    for (const record of page) {
      if (record.tenantScope !== "*") collected.push(summaryOf(record));
      if (collected.length === base.limit) break;
    }
    const last = page.at(-1);
    if (page.length < pageLimit || last === undefined) break;
    after = { createdAt: last.createdAt, experimentId: last.experimentId };
  }
  return collected;
}

function list(context: RouteContext): Promise<unknown> {
  const {
    workflow,
    limit = DEFAULT_LIMIT,
    status,
  } = queryOf(context.query, LIST) as {
    readonly workflow?: string;
    readonly limit?: number;
    readonly status?: readonly string[];
  };
  if (limit < 1 || limit > MAX_LIMIT)
    throw invalidQuery(`limit is a whole number from 1 to ${String(MAX_LIMIT)}`);
  const statuses = statusesOf(status);
  const scope = scopeOf(context);
  return listScoped(context, {
    ...(workflow === undefined ? {} : { workflow }),
    ...(statuses === undefined ? {} : { statuses }),
    ...("tenantId" in scope ? { tenantId: scope.tenantId } : {}),
    limit,
  });
}

async function status(context: RouteContext): Promise<unknown> {
  queryOf(context.query, {});
  const experimentId = pathValue(context, "experimentId");
  await findAuthorizedExperiment(context, experimentId, false);
  return context.app.experiments.status(experimentId);
}

async function gate(context: RouteContext): Promise<unknown> {
  const { variant } = queryOf(context.query, { texts: ["variant"] }) as {
    readonly variant?: string;
  };
  if (variant === undefined || variant.trim() === "")
    throw invalidQuery("variant names the variant to check");
  const experimentId = pathValue(context, "experimentId");
  await findAuthorizedExperiment(context, experimentId, false);
  const verdict = await context.app.experiments.gate(experimentId, variant);
  return { experimentId, variantId: variant, verdict, recommendedExitCode: EXIT_CODE_OF[verdict] };
}

export const EXPERIMENT_ROUTES: readonly ReadRoute[] = [
  { method: "GET", path: "/experiments", capability: "read", handle: list },
  { method: "GET", path: "/experiments/:experimentId", capability: "read", handle: status },
  { method: "GET", path: "/experiments/:experimentId/gate", capability: "read", handle: gate },
];
