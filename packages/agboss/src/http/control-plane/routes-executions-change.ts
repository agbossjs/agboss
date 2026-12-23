import {
  exportedRecordLine,
  historyRecordsOf,
} from "../../infrastructure/execution-history-export.js";
import { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import { bodyOf } from "./body.js";
import { holdsCapability } from "./rbac.js";
import { ControlPlaneRefusal } from "./refusal.js";
import { changeOf, flagField, scopedChangeOf, textField } from "./mutation-input.js";
import { streamOf } from "./ndjson.js";
import type { Route, RouteContext } from "./route-types.js";
import { requireAllTenants } from "./scope.js";

/** The remaining changes (#1626): an execution's feedback, the export of kept executions, the activation of a build. */

const EARLIEST = new Date("1970-01-01T00:00:00.000Z");
const LATEST = new Date("9999-12-31T23:59:59.999Z");

async function feedback(context: RouteContext): Promise<unknown> {
  const { body, tenantId } = await changeOf(context, [
    "score",
    "kind",
    "tags",
    "comment",
    "outcome",
  ]);
  // the feedback names who gave it: the principal, as a tag the record keeps beside the others (a tags that is no list is the application's to refuse)
  const given = body.tags;
  const tags =
    given === undefined || Array.isArray(given)
      ? [...((given as unknown[] | undefined) ?? []), `operator:${context.principal.actor.id}`]
      : given;
  const request = Object.fromEntries(
    Object.entries({ ...body, tags, tenantId, executionId: context.params.id }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  return context.app.recordFeedback(request as never);
}

const dateOf = (body: Readonly<Record<string, unknown>>, name: string, fallback: Date): Date => {
  const text = textField(body, name);
  const at = text === undefined ? fallback : new Date(text);
  if (Number.isNaN(at.getTime()))
    throw new ControlPlaneRefusal(
      400,
      "control.body-invalid",
      `${name} is an ISO 8601 date or time`,
    );
  return at;
};

/** The kept executions as JSON lines; one tenant's (an `operator` of it), or every tenant's (an `admin`). */
async function exportRecords(context: RouteContext): Promise<unknown> {
  const { body, scope } = await scopedChangeOf(context, [
    "since",
    "until",
    "includeRunning",
    "workflow",
  ]);
  if ("allTenants" in scope && !holdsCapability(context.principal, "admin"))
    throw new ControlPlaneRefusal(
      403,
      "control.capability-forbidden",
      "the caller's role lacks this capability",
    );
  const history = context.app.resolve(ExecutionHistoryRepository);
  const workflow = textField(body, "workflow");
  const query = {
    tenantId: "tenantId" in scope ? scope.tenantId : undefined,
    from: dateOf(body, "since", EARLIEST),
    to: dateOf(body, "until", LATEST),
    includeRunning: flagField(body, "includeRunning") === true,
    ...(workflow === undefined ? {} : { workflow }),
  };
  return streamOf(context.res, context.clock, async (write) => {
    for await (const record of historyRecordsOf(history, query))
      await write(exportedRecordLine(record));
  });
}

async function activate(context: RouteContext): Promise<unknown> {
  const body = await bodyOf(context.req, context.maxBody, ["buildId", "dryRun"]);
  requireAllTenants(context);
  const buildId = textField(body, "buildId");
  if (buildId === undefined)
    throw new ControlPlaneRefusal(400, "control.body-invalid", "buildId is required");
  const dryRun = flagField(body, "dryRun");
  return context.app.activateBuild({ buildId, ...(dryRun === undefined ? {} : { dryRun }) });
}

export const EXECUTION_CHANGE_ROUTES: readonly Route[] = [
  {
    method: "POST",
    path: "/executions/:id/feedback",
    capability: "operate",
    audit: "executions.feedback",
    handle: feedback,
  },
  {
    method: "POST",
    path: "/executions/export",
    capability: "operate",
    audit: "executions.export",
    handle: exportRecords,
  },
  {
    method: "POST",
    path: "/snapshots/activate",
    capability: "admin",
    audit: "snapshots.activate",
    handle: activate,
  },
];
