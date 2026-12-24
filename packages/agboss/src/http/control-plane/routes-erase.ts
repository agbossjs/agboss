import type { EraseOptions, EraseReport, EraseSelection } from "../../app/erase-types.js";
import type { ErasureBlockedByPausesError } from "../../app/erase-scope.js";
import { ms } from "../../units/index.js";
import { bodyOf } from "./body.js";
import { answerForChange } from "./failure.js";
import { ControlPlaneRefusal } from "./refusal.js";
import {
  flagField,
  given,
  invalidBody,
  numberField,
  selectorField,
  textField,
} from "./mutation-input.js";
import { holdsCapability, reachesTenant } from "./rbac.js";
import {
  pathValue,
  type Change,
  type ChangeResult,
  type ChangeRoute,
  type ReadRoute,
  type RouteContext,
} from "./route-types.js";
import { namedTenantOf } from "./scope.js";
import { streamOf } from "./ndjson.js";

/**
 * The erasure routes (#1626): `erase` is a capability of its own. The selection's tenant is always named and must be one the
 * caller reaches; a job of another tenant is no more known than one nobody opened. Nothing here logs, echoes or keeps the id
 * of an actor an actor request names: the report carries its pseudonym only.
 */

const KEYS = [
  "selection",
  "wholeTenant",
  "dryRun",
  "abandonUndo",
  "undoDrainTimeoutMs",
  "anonymiseOrgId",
  "reassignOpenPausesTo",
  "streamProvenance",
] as const;
/** What narrows an erasure to less than its tenant, and the kind the audit calls it. */
const NARROWER = [
  ["ownerId", "owner"],
  ["threadId", "thread"],
  ["actorId", "actor"],
] as const;
const SELECTION: readonly string[] = ["tenantId", ...NARROWER.map(([field]) => field)];

type Body = Readonly<Record<string, unknown>>;

/** The selection's own object: only its four fields. */
function selectionFieldsOf(raw: unknown): Body {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw invalidBody("selection is an object");
  if (Object.keys(raw).some((key) => !SELECTION.includes(key)))
    throw invalidBody("selection names a field this route does not take");
  return raw as Body;
}

/**
 * What is erased, in a tenant the request names and the caller reaches. An erasure cannot be undone, so nothing about it is
 * taken for granted: no tenant is filled in, and a whole tenant is erased only when `wholeTenant: true` says so — a client that
 * lost its `ownerId` on the way sends just that selection.
 */
function selectionOf(
  context: RouteContext,
  body: Body,
): { readonly selection: EraseSelection; readonly forgets?: Change["forgets"] } {
  const fields = selectionFieldsOf(body.selection);
  const tenantId = selectorField(fields, "tenantId");
  if (tenantId === undefined) throw invalidBody("selection.tenantId is required");
  namedTenantOf(context, tenantId);
  const narrower = NARROWER.flatMap(([field, kind]) => {
    const key = selectorField(fields, field);
    return key === undefined ? [] : [{ field, kind, key }];
  });
  const isWhole = flagField(body, "wholeTenant") === true;
  if (narrower.length + Number(isWhole) !== 1)
    throw invalidBody(
      "name an ownerId, a threadId or an actorId in the selection, or wholeTenant: true, one of them",
    );
  const [first] = narrower;
  const selection = {
    tenantId,
    ...Object.fromEntries(narrower.map(({ field, key }) => [field, key])),
  } as EraseSelection;
  return { selection, ...(first === undefined ? {} : { forgets: first }) };
}

/** What an erasure takes besides its selection. */
function optionsOf(body: Body): EraseOptions {
  const drain = numberField(body, "undoDrainTimeoutMs");
  return given({
    dryRun: flagField(body, "dryRun"),
    abandonUndo: flagField(body, "abandonUndo"),
    anonymiseOrgId: flagField(body, "anonymiseOrgId"),
    reassignOpenPausesTo: textField(body, "reassignOpenPausesTo"),
    undoDrainTimeout: drain === undefined ? undefined : ms(drain),
  });
}

/** An option only an actor's erasure reads is refused of any other: it would be ignored. */
function assertNoActorOption({ anonymiseOrgId, reassignOpenPausesTo }: EraseOptions): void {
  if (anonymiseOrgId === true || reassignOpenPausesTo !== undefined)
    throw invalidBody("anonymiseOrgId and reassignOpenPausesTo need an actorId in the selection");
}

/** What the audit says of a report: `blocked-by-undo` erased nothing, though the request went through. */
const resultOf = (report: EraseReport | undefined): ChangeResult =>
  report === undefined ? {} : { result: report.status };

/**
 * An actor's open pauses refuse its erasure. Their ids are named to a caller who may hold them (`pause:capability`); an `eraser` may
 * not, and is told the refusal alone.
 */
function namingPauses({ principal }: RouteContext, error: unknown): Error {
  const refusal = answerForChange(error);
  if (
    refusal.code !== "erasure.blocked-by-open-pauses" ||
    refusal.mayHaveRun ||
    !holdsCapability(principal, "pause:capability")
  )
    return error as Error;
  const { pauseIds } = error as ErasureBlockedByPausesError;
  return new ControlPlaneRefusal(refusal.status, refusal.code, refusal.message, { pauseIds });
}

async function erase(context: RouteContext): Promise<Change> {
  const body = await bodyOf(context.req, context.maxBody, KEYS);
  const { selection, forgets } = selectionOf(context, body);
  const options = optionsOf(body);
  if (forgets?.kind !== "actor") assertNoActorOption(options);
  const { app, res, clock } = context;
  let report: EraseReport | undefined;
  const erased = async (more: EraseOptions = {}): Promise<EraseReport> => {
    try {
      report = await app.eraseData(selection, { ...options, ...more });
      return report;
    } catch (error) {
      throw namingPauses(context, error);
    }
  };
  const streamed = (): Promise<undefined> =>
    streamOf(
      res,
      clock,
      async (write) => {
        const provenanceManifest: EraseOptions["provenanceManifest"] = ({ kind, tenantId, id }) =>
          write({ kind: "provenance", entryKind: kind, tenantId, id });
        await write({ kind: "report", report: await erased({ provenanceManifest }) });
      },
      options.dryRun === true ? {} : { mayHaveRun: true },
    );
  const isStreamed = flagField(body, "streamProvenance") === true;
  return {
    tenantId: selection.tenantId,
    target: { selection: forgets?.kind ?? "tenant" },
    ...(forgets === undefined ? {} : { forgets }),
    isDryRun: options.dryRun === true,
    result: () => resultOf(report),
    run: isStreamed ? streamed : () => erased(),
  };
}

/** The report of a job in a tenant the caller reaches; another's is as good as a job nobody opened. */
async function reportOf(context: RouteContext): Promise<EraseReport> {
  const report = await context.app.erasureStatus(pathValue(context, "jobId"));
  if (
    report === undefined ||
    !reachesTenant(context.principal.allowedTenants, report.selector.tenantId)
  )
    throw new ControlPlaneRefusal(404, "erase.unknown-job", "no erasure job has this id");
  return report;
}

async function cancel(context: RouteContext): Promise<Change> {
  await bodyOf(context.req, context.maxBody, []);
  const { selector } = await reportOf(context);
  const jobId = pathValue(context, "jobId");
  let report: EraseReport | undefined;
  return {
    tenantId: selector.tenantId,
    target: { jobId },
    result: () => resultOf(report),
    run: async () => {
      report = await context.app.cancelErasure(jobId);
      return report;
    },
  };
}

export const ERASE_ROUTES: readonly (ChangeRoute | ReadRoute)[] = [
  {
    method: "POST",
    path: "/erase",
    capability: "erase",
    action: "erase.start",
    isErasure: true,
    plan: erase,
  },
  { method: "GET", path: "/erase/:jobId", capability: "erase", handle: reportOf },
  {
    method: "POST",
    path: "/erase/:jobId/cancel",
    capability: "erase",
    action: "erase.cancel",
    isErasure: true,
    plan: cancel,
  },
];
