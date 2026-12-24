import {
  exportedRecordLine,
  historyRecordsOf,
} from "../../infrastructure/execution-history-export.js";
import { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import { bodyOf } from "./body.js";
import {
  changeOf,
  flagField,
  given,
  invalidBody,
  scopedChangeOf,
  textField,
} from "./mutation-input.js";
import { streamOf } from "./ndjson.js";
import { pathValue, type Change, type ChangeRoute, type RouteContext } from "./route-types.js";
import { requireAllTenants, requireCapability, requireKeptRecords } from "./scope.js";

/** The remaining changes (#1626): an execution's feedback, an operator's word on an outbound call (#1843), the export of kept executions, the activation of a build. */

const EARLIEST = new Date("1970-01-01T00:00:00.000Z");
const LATEST = new Date("9999-12-31T23:59:59.999Z");

async function feedback(context: RouteContext): Promise<Change> {
  const keys = ["score", "kind", "tags", "comment", "outcome"];
  const { body, tenant } = await changeOf(context, keys);
  const executionId = pathValue(context, "id");
  const request = { ...body, ...tenant, executionId };
  return {
    ...tenant,
    target: { executionId },
    // the application checks every field of the request itself
    run: () => context.app.recordFeedback(request as never),
  };
}

async function settleOutbound(context: RouteContext): Promise<Change> {
  const { body, tenant } = await changeOf(context, ["outcome", "result", "reason"]);
  const request = { ...body, ...tenant, id: pathValue(context, "id") };
  return {
    ...tenant,
    target: { outboundCall: request.id },
    // the application checks every field of the request itself
    run: () =>
      context.app.settleOutboundCall({ ...request, actor: context.principal.actor } as never),
  };
}

/** A date (UTC), or a time that says its offset: what `Date` would guess of any other text is not what was meant. */
const ISO_8601 =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;

const dateOf = (body: Readonly<Record<string, unknown>>, name: string, fallback: Date): Date => {
  const text = textField(body, name);
  if (text === undefined) return fallback;
  const at = new Date(text);
  if (!ISO_8601.test(text) || Number.isNaN(at.getTime()))
    throw invalidBody(`${name} is an ISO 8601 date, or a time with its offset`);
  return at;
};

/** The kept executions as JSON lines; one tenant's (an `operator` of it), or every tenant's (an `admin`). */
async function exportRecords(context: RouteContext): Promise<Change> {
  const keys = ["since", "until", "includeRunning", "workflow"];
  const { body, scope } = await scopedChangeOf(context, keys);
  // the store is read here, behind no gate of the application's: a tenant left out would be every tenant
  if (!("allTenants" in scope) && scope.tenantId === undefined)
    throw invalidBody("name a tenantId, or allTenants: true");
  if ("allTenants" in scope) requireCapability(context, "admin");
  const query = {
    tenantId: "allTenants" in scope ? undefined : scope.tenantId,
    from: dateOf(body, "since", EARLIEST),
    to: dateOf(body, "until", LATEST),
    includeRunning: flagField(body, "includeRunning") === true,
    ...given({ workflow: textField(body, "workflow") }),
  };
  requireKeptRecords(context);
  const history = context.app.resolve(ExecutionHistoryRepository);
  return {
    ...("allTenants" in scope ? { target: scope } : { ...scope, target: {} }),
    run: () =>
      streamOf(context.res, context.clock, async (write) => {
        for await (const record of historyRecordsOf(history, query))
          await write(exportedRecordLine(record));
      }),
  };
}

async function activate(context: RouteContext): Promise<Change> {
  const body = await bodyOf(context.req, context.maxBody, ["buildId", "dryRun"]);
  requireAllTenants(context);
  const buildId = textField(body, "buildId");
  if (buildId === undefined) throw invalidBody("buildId is required");
  const dryRun = flagField(body, "dryRun");
  return {
    target: { buildId },
    isDryRun: dryRun === true,
    run: () => context.app.activateBuild({ buildId, ...given({ dryRun }) }),
  };
}

export const EXECUTION_CHANGE_ROUTES: readonly ChangeRoute[] = [
  {
    method: "POST",
    path: "/executions/:id/feedback",
    capability: "operate",
    action: "executions.feedback",
    plan: feedback,
  },
  {
    method: "POST",
    path: "/outbound-calls/:id/settle",
    capability: "operate",
    action: "outbound-calls.settle",
    plan: settleOutbound,
  },
  {
    method: "POST",
    path: "/executions/export",
    capability: "operate",
    action: "executions.export",
    isReadOnly: true,
    plan: exportRecords,
  },
  {
    method: "POST",
    path: "/snapshots/activate",
    capability: "admin",
    action: "snapshots.activate",
    plan: activate,
  },
];
