import { Timeout } from "../../units/index.js";
import { pauseDryRun } from "./dry-run.js";
import { ControlPlaneRefusal } from "./refusal.js";
import { changeOf, flagField, numberField, textField } from "./mutation-input.js";
import type { Route, RouteContext } from "./route-types.js";

/** The routes that act on a pause (#1626): answer, reassign, change its deadline. The actor is the principal's. */

/** The caller of a pause change: the thread's owner the operator names, else the principal as the channel's side. */
const callerOf = (context: RouteContext, tenantId: string, ownerId: string | undefined) =>
  ownerId === undefined ? { tenantId, actor: context.principal.actor } : { tenantId, ownerId };

async function answer(context: RouteContext): Promise<unknown> {
  const { body, tenantId } = await changeOf(context, [
    "decision",
    "reply",
    "ownerId",
    "includeRecord",
  ]);
  const pauseId = context.params.pauseId as string;
  if ((body.decision === undefined) === (body.reply === undefined))
    throw new ControlPlaneRefusal(
      400,
      "control.body-invalid",
      "name a decision or a reply, one of them",
    );
  const request =
    body.decision === undefined
      ? { pauseId, reply: textField(body, "reply") ?? "" }
      : { pauseId, decision: body.decision };
  const includeRecord = flagField(body, "includeRecord");
  return context.app.resume(request, {
    ...callerOf(context, tenantId, textField(body, "ownerId")),
    ...(includeRecord === undefined ? {} : { includeRecord }),
  });
}

/** A deadline in the body: milliseconds, or `"none"` for no deadline. */
const deadlineOf = (body: Readonly<Record<string, unknown>>, name: string) =>
  body[name] === "none" ? Timeout.None : numberField(body, name);

async function reassign(context: RouteContext): Promise<unknown> {
  const { body, tenantId } = await changeOf(context, [
    "assignees",
    "target",
    "channel",
    "timeout",
    "reason",
    "dryRun",
    "ownerId",
  ]);
  const pauseId = context.params.pauseId as string;
  const { assignees, timeout } = {
    assignees: body.assignees,
    timeout: numberField(body, "timeout"),
  };
  if (
    assignees !== undefined &&
    !(Array.isArray(assignees) && assignees.every((one) => typeof one === "string"))
  )
    throw new ControlPlaneRefusal(400, "control.body-invalid", "assignees is a list of text");
  const asked = Object.fromEntries(
    Object.entries({
      assignees,
      timeout,
      target: textField(body, "target"),
      channel: textField(body, "channel"),
      reason: textField(body, "reason"),
    }).filter(([, value]) => value !== undefined),
  );
  if (flagField(body, "dryRun") === true) return pauseDryRun(context.app, pauseId, tenantId, asked);
  return context.app.reassignPause(
    { pauseId, ...asked },
    callerOf(context, tenantId, textField(body, "ownerId")),
  );
}

async function timeout(context: RouteContext): Promise<unknown> {
  const { body, tenantId } = await changeOf(context, [
    "timeout",
    "clear",
    "reason",
    "dryRun",
    "ownerId",
  ]);
  const pauseId = context.params.pauseId as string;
  const clear = flagField(body, "clear") === true;
  if (clear === (body.timeout !== undefined))
    throw new ControlPlaneRefusal(
      400,
      "control.body-invalid",
      "name a timeout, or clear: true, one of them",
    );
  const reason = textField(body, "reason");
  const asked = {
    timeout: clear ? Timeout.None : (deadlineOf(body, "timeout") ?? Timeout.None),
    ...(reason === undefined ? {} : { reason }),
  };
  if (flagField(body, "dryRun") === true) return pauseDryRun(context.app, pauseId, tenantId, asked);
  return context.app.setPauseTimeout(
    { pauseId, ...asked },
    callerOf(context, tenantId, textField(body, "ownerId")),
  );
}

export const PAUSE_ROUTES: readonly Route[] = [
  {
    method: "POST",
    path: "/pauses/:pauseId/answer",
    capability: "operate",
    audit: "pauses.answer",
    handle: answer,
  },
  {
    method: "POST",
    path: "/pauses/:pauseId/reassign",
    capability: "operate",
    audit: "pauses.reassign",
    handle: reassign,
  },
  {
    method: "POST",
    path: "/pauses/:pauseId/timeout",
    capability: "operate",
    audit: "pauses.timeout",
    handle: timeout,
  },
];
