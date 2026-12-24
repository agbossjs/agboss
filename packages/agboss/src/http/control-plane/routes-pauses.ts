import type { PauseActor } from "../../channels/pause-contexts.js";
import { DEFAULT_TENANT_ID } from "../../flow/context/tenant-context.js";
import { pauseKeyOf } from "../../infrastructure/pause-key.js";
import { Timeout, type Milliseconds } from "../../units/index.js";
import { pauseDryRun } from "./dry-run.js";
import {
  changeOf,
  flagField,
  given,
  invalidBody,
  numberField,
  textField,
  type NamedTenant,
} from "./mutation-input.js";
import { pathValue, type Change, type ChangeRoute, type RouteContext } from "./route-types.js";

/** The routes that act on a pause (#1626): answer, reassign, change its deadline. The actor is the principal's. */

/**
 * The caller of a pause change: always the principal, as the channel's side. A request never names an `ownerId`: an
 * owner's pause answered "as its owner" would record the end user, not the operator who did it — fail closed.
 */
const callerOf = (
  context: RouteContext,
  tenant: NamedTenant,
): NamedTenant & { readonly actor: PauseActor } => ({ ...tenant, actor: context.principal.actor });

/** The change of a pause that `run` makes; the audit names the pause by its key: its id is the right to answer it. */
const ofPause = (
  pauseId: string,
  tenant: NamedTenant,
  run: Change["run"],
  isDryRun = false,
): Change => ({
  ...tenant,
  target: { pauseKey: pauseKeyOf(tenant.tenantId ?? DEFAULT_TENANT_ID, pauseId) },
  isDryRun,
  run,
});

async function answer(context: RouteContext): Promise<Change> {
  const { body, tenant } = await changeOf(context, ["decision", "reply", "includeRecord"]);
  const pauseId = pathValue(context, "pauseId");
  const reply = textField(body, "reply");
  if ((body.decision === undefined) === (reply === undefined))
    throw invalidBody("name a decision or a reply, one of them");
  const request = reply === undefined ? { pauseId, decision: body.decision } : { pauseId, reply };
  const options = {
    ...callerOf(context, tenant),
    ...given({ includeRecord: flagField(body, "includeRecord") }),
  };
  return ofPause(pauseId, tenant, () => context.app.resume(request, options));
}

/** A deadline in the body: milliseconds, or `"none"` for no deadline. */
const deadlineOf = (
  body: Readonly<Record<string, unknown>>,
  name: string,
): number | Timeout | undefined => (body[name] === "none" ? Timeout.None : numberField(body, name));

/** A body field read as a list of text, or absent. */
function textsField(
  body: Readonly<Record<string, unknown>>,
  name: string,
): readonly string[] | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((one): one is string => typeof one === "string"))
    throw invalidBody(`${name} is a list of text`);
  return value;
}

async function reassign(context: RouteContext): Promise<Change> {
  const keys = ["assignees", "target", "channel", "timeout", "reason", "dryRun"];
  const { body, tenant } = await changeOf(context, keys);
  const { app } = context;
  const pauseId = pathValue(context, "pauseId");
  const asked = given({
    assignees: textsField(body, "assignees"),
    timeout: numberField(body, "timeout") as Milliseconds | undefined,
    target: textField(body, "target"),
    channel: textField(body, "channel"),
    reason: textField(body, "reason"),
  });
  if (flagField(body, "dryRun") === true)
    return ofPause(pauseId, tenant, () => pauseDryRun(app, pauseId, tenant, asked), true);
  const caller = callerOf(context, tenant);
  return ofPause(pauseId, tenant, () => app.reassignPause({ pauseId, ...asked }, caller));
}

async function timeout(context: RouteContext): Promise<Change> {
  const { body, tenant } = await changeOf(context, ["timeout", "clear", "reason", "dryRun"]);
  const { app } = context;
  const pauseId = pathValue(context, "pauseId");
  const isCleared = flagField(body, "clear") === true;
  if (isCleared === (body.timeout !== undefined))
    throw invalidBody("name a timeout, or clear: true, one of them");
  const asked = {
    timeout: (deadlineOf(body, "timeout") ?? Timeout.None) as Milliseconds | Timeout,
    ...given({ reason: textField(body, "reason") }),
  };
  if (flagField(body, "dryRun") === true)
    return ofPause(pauseId, tenant, () => pauseDryRun(app, pauseId, tenant, asked), true);
  const caller = callerOf(context, tenant);
  return ofPause(pauseId, tenant, () => app.setPauseTimeout({ pauseId, ...asked }, caller));
}

export const PAUSE_ROUTES: readonly ChangeRoute[] = [
  {
    method: "POST",
    path: "/pauses/:pauseId/answer",
    capability: "operate",
    action: "pauses.answer",
    plan: answer,
  },
  {
    method: "POST",
    path: "/pauses/:pauseId/reassign",
    capability: "operate",
    action: "pauses.reassign",
    plan: reassign,
  },
  {
    method: "POST",
    path: "/pauses/:pauseId/timeout",
    capability: "operate",
    action: "pauses.timeout",
    plan: timeout,
  },
];
