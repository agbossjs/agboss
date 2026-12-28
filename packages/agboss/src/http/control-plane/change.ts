import type { ServerResponse } from "node:http";
import { ChangeAudit, type AuditParts, type ChangeEnd } from "./audit.js";
import { answerFor, answerForChange } from "./failure.js";
import { wasStreamFailure } from "./ndjson.js";
import { ControlPlaneRefusal, sendData } from "./refusal.js";
import type { Change, ChangeRoute, ChangeTarget, RouteContext } from "./route-types.js";
import { requireCapability } from "./scope.js";

/** The header of an answer whose change ran without its `attempted` entry: an emergency's only (#1626, ADR-0047). */
const AUDIT_DEGRADED_HEADER = "x-agboss-audit-degraded";

/** A stream that broke after its first line: its status was sent, its last line says it failed. */
const streamFailed = (mayHaveRun: boolean): ControlPlaneRefusal =>
  new ControlPlaneRefusal(200, "control.stream-failed", "the stream failed", { mayHaveRun });

/** What the client was sent, told when its response is over. */
type Sent = Pick<ChangeEnd, "status" | "isAborted">;

/** What a client that left before its answer was sent. */
const NOTHING_SENT: Sent = { status: 0, isAborted: true };

/** What the client was sent, once its response is over: answered, or cut off. */
const sentOf = (res: ServerResponse): Promise<Sent> =>
  new Promise((resolve) => {
    const read = (): void => {
      resolve({ status: res.headersSent ? res.statusCode : 0, isAborted: !res.writableFinished });
    };
    if (res.destroyed) read();
    else res.once("close", read);
  });

/**
 * Whether the client left before anything was sent. Asked of the socket as the change ends: the response hears of it a turn
 * later, takes an answer all the same and says it sent it — a `200` nobody got. The request's own socket is `null` once its
 * body was refused half read.
 */
const isUnanswered = ({ res }: RouteContext): boolean =>
  !res.headersSent && res.socket?.destroyed === true;

/** The change of a request, read and checked: a parameter in the query of one is refused — it would be ignored, `dryRun` too. */
async function planned(route: ChangeRoute, context: RouteContext): Promise<Change> {
  requireCapability(context, route.capability);
  if (context.query.size > 0)
    throw new ControlPlaneRefusal(
      400,
      "control.query-invalid",
      "a change takes its fields in the body, none in the query",
    );
  return route.plan(context);
}

/** Asks for the entry before the change: without it nothing runs, but for an emergency, whose answer says so. */
async function attempted(
  audit: ChangeAudit,
  route: ChangeRoute,
  change: Change,
  res: ServerResponse,
): Promise<void> {
  if (await audit.attempted(change)) return;
  if (route.isEmergency !== true)
    throw new ControlPlaneRefusal(
      503,
      "control.audit-unavailable",
      "nothing was changed: the audit entry of the change could not be written",
    );
  res.setHeader(AUDIT_DEGRADED_HEADER, "true");
}

/** Whether running a change writes anything: a dry run and an export do not. */
const writes = (route: ChangeRoute, change: Change): boolean =>
  change.isDryRun !== true && route.isReadOnly !== true;

/** Asks the application and answers what it said; a failure of either is that of a change which may have been made. */
async function ran(route: ChangeRoute, change: Change, context: RouteContext): Promise<boolean> {
  try {
    const data = await change.run();
    const hasLeft = isUnanswered(context);
    if (data !== undefined) sendData(context.res, data);
    return hasLeft;
  } catch (error) {
    throw writes(route, change) ? answerForChange(error) : answerFor(error);
  }
}

/** Runs a changing route: planned, audited, run, answered, and audited again once all of it is over. */
export async function changed(
  parts: AuditParts,
  route: ChangeRoute,
  context: RouteContext,
  requestId: string,
): Promise<void> {
  const { res, principal } = context;
  const sent = sentOf(res);
  const audit = new ChangeAudit(parts, route, principal.actor.id, requestId);
  let change: Change | undefined;
  let partialTarget: ChangeTarget = {};
  let refusal: ControlPlaneRefusal | undefined;
  // Stryker disable next-line BooleanLiteral: hasLeft is always assigned in try or catch before finally reads it
  let hasLeft = false;
  const noted: RouteContext = {
    ...context,
    noteTarget: (extra) => {
      partialTarget = { ...partialTarget, ...extra };
    },
  };
  try {
    change = await planned(route, noted);
    await attempted(audit, route, change, res);
    hasLeft = await ran(route, change, context);
  } catch (error) {
    refusal = answerFor(error);
    hasLeft = isUnanswered(context);
    throw refusal;
  } finally {
    void sent.then(async (end) => {
      const mayHaveRun = change !== undefined && writes(route, change);
      const broken = wasStreamFailure(res) ? streamFailed(mayHaveRun) : undefined;
      const about =
        change ??
        (Object.keys(partialTarget).length === 0
          ? undefined
          : { target: partialTarget, run: () => Promise.resolve(undefined) });
      await audit.outcome(about, {
        ...(hasLeft ? NOTHING_SENT : end),
        refusal: refusal ?? broken,
      });
    });
  }
}
