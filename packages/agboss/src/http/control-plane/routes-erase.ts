import type { EraseReport, EraseSelection } from "../../app/erase-types.js";
import { seconds } from "../../units/index.js";
import { bodyOf } from "./body.js";
import { ControlPlaneRefusal } from "./refusal.js";
import { flagField, numberField, textField } from "./mutation-input.js";
import type { Route, RouteContext } from "./route-types.js";
import { tenantOf } from "./scope.js";
import { streamOf } from "./ndjson.js";

/**
 * The erasure routes (#1626): `erase` is a capability of its own. The selection's tenant must be one the caller reaches; a
 * job of another tenant is no more known than one nobody opened. Nothing here logs, echoes or keeps the id of an actor an
 * actor request names: the report carries its pseudonym only.
 */

const KEYS = [
  "selection",
  "dryRun",
  "abandonUndo",
  "undoDrainTimeoutMs",
  "anonymiseOrgId",
  "reassignOpenPausesTo",
  "streamProvenance",
] as const;
const SELECTION = ["tenantId", "ownerId", "threadId", "actorId"] as const;

const invalid = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.body-invalid", message);

/** The selection of the body: only its four fields, text all, in a tenant the caller reaches. */
function selectionOf(context: RouteContext, raw: unknown): EraseSelection {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw invalid("selection is an object");
  const given = raw as Record<string, unknown>;
  if (Object.keys(given).some((key) => !(SELECTION as readonly string[]).includes(key)))
    throw invalid("selection names a field this route does not take");
  const selection = Object.fromEntries(
    SELECTION.map((key) => [key, textField(given, key)]).filter(([, value]) => value !== undefined),
  );
  return { ...selection, tenantId: tenantOf(context, selection.tenantId) } as EraseSelection;
}

async function erase(context: RouteContext): Promise<unknown> {
  const body = await bodyOf(context.req, context.maxBody, KEYS);
  const selection = selectionOf(context, body.selection);
  const drain = numberField(body, "undoDrainTimeoutMs");
  const options = Object.fromEntries(
    Object.entries({
      dryRun: flagField(body, "dryRun"),
      abandonUndo: flagField(body, "abandonUndo"),
      anonymiseOrgId: flagField(body, "anonymiseOrgId"),
      reassignOpenPausesTo: textField(body, "reassignOpenPausesTo"),
      undoDrainTimeout: drain === undefined ? undefined : seconds(drain / 1000),
    }).filter(([, value]) => value !== undefined),
  );
  if (flagField(body, "streamProvenance") !== true)
    return context.app.eraseData(selection, options);
  return streamOf(context.res, context.clock, (write) =>
    context.app
      .eraseData(selection, {
        ...options,
        provenanceManifest: ({ kind, tenantId, id }) =>
          write({ kind: "provenance", entryKind: kind, tenantId, id }),
      })
      .then((report) => write({ kind: "report", report })),
  );
}

/** The report of a job in a tenant the caller reaches; another's is as good as a job nobody opened. */
async function reportOf(context: RouteContext): Promise<EraseReport> {
  const report = await context.app.erasureStatus(context.params.jobId as string);
  const reaches = report !== undefined && isReachable(context, report.selector.tenantId);
  if (!reaches)
    throw new ControlPlaneRefusal(404, "erase.unknown-job", "no erasure job has this id");
  return report;
}

const isReachable = (context: RouteContext, tenantId: string): boolean => {
  try {
    tenantOf(context, tenantId);
    return true;
  } catch {
    return false;
  }
};

async function cancel(context: RouteContext): Promise<unknown> {
  await bodyOf(context.req, context.maxBody, []);
  await reportOf(context);
  return context.app.cancelErasure(context.params.jobId as string);
}

export const ERASE_ROUTES: readonly Route[] = [
  {
    method: "POST",
    path: "/erase",
    capability: "erase",
    audit: "erase.start",
    isErasure: true,
    handle: erase,
  },
  { method: "GET", path: "/erase/:jobId", capability: "erase", handle: reportOf },
  {
    method: "POST",
    path: "/erase/:jobId/cancel",
    capability: "erase",
    audit: "erase.cancel",
    isErasure: true,
    handle: cancel,
  },
];
