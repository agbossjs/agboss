import type { PauseActor } from "../../channels/pause-contexts.js";
import { DEFAULT_TENANT_ID } from "../../flow/context/tenant-context.js";
import { pauseKeyOf } from "../../infrastructure/pause-key.js";
import {
  Timeout,
  workDays,
  workMin,
  type Milliseconds,
  type WorkingDuration,
} from "../../units/index.js";
import { pauseDryRun } from "./dry-run.js";
import { overrideOf, type AssigneeOverride } from "./pause-override.js";
import {
  changeOf,
  flagField,
  given,
  invalidBody,
  numberField,
  textField,
  type NamedTenant,
} from "./mutation-input.js";
import {
  pathValue,
  type Change,
  type ChangeRoute,
  type ChangeTarget,
  type RouteContext,
} from "./route-types.js";

/** The routes that act on a pause (#1626): answer, reassign, change its deadline. The actor is the principal's. */

/**
 * The caller of a pause change: always the principal, as the channel's side. A request never names an `ownerId`: an
 * owner's pause answered "as its owner" would record the end user, not the operator who did it — fail closed.
 */
const callerOf = (
  context: RouteContext,
  tenant: NamedTenant,
  override: AssigneeOverride | undefined,
): NamedTenant & { readonly actor: PauseActor; readonly anyAssignee?: true } => ({
  ...tenant,
  actor: context.principal.actor,
  ...(override === undefined ? {} : { anyAssignee: true }),
});

/** The change of a pause that `run` makes; the audit names the pause by its key: its id is the right to answer it. */
const ofPause = (
  pauseId: string,
  tenant: NamedTenant,
  run: Change["run"],
  {
    isDryRun = false,
    about = {},
    override,
  }: {
    readonly isDryRun?: boolean;
    readonly about?: ChangeTarget;
    readonly override: AssigneeOverride | undefined;
  },
): Change => ({
  ...tenant,
  target: {
    pauseKey: pauseKeyOf(tenant.tenantId ?? DEFAULT_TENANT_ID, pauseId),
    ...about,
    ...override?.about,
  },
  ...(override?.bypasses === undefined ? {} : { bypasses: override.bypasses }),
  isDryRun,
  run,
});

async function answer(context: RouteContext): Promise<Change> {
  const { body, tenant } = await changeOf(context, [
    "decision",
    "reply",
    "includeRecord",
    "anyAssignee",
  ]);
  const pauseId = pathValue(context, "pauseId");
  const reply = textField(body, "reply");
  if ((body.decision === undefined) === (reply === undefined))
    throw invalidBody("name a decision or a reply, one of them");
  const request = reply === undefined ? { pauseId, decision: body.decision } : { pauseId, reply };
  const included = given({ includeRecord: flagField(body, "includeRecord") });
  const override = await overrideOf(context, body, pauseId, tenant);
  const options = { ...callerOf(context, tenant, override), ...included };
  return ofPause(pauseId, tenant, () => context.app.resume(request, options), { override });
}

/**
 * A duration in the body: a whole number of milliseconds, or working time of the pause's calendar as its JSON
 * says it, `{ "unit": "ms" | "days", "amount": <above 0> }`.
 */
function durationField(
  body: Readonly<Record<string, unknown>>,
  name: string,
): Milliseconds | WorkingDuration | undefined {
  const value = body[name];
  if (typeof value !== "object" || value === null)
    return numberField(body, name) as Milliseconds | undefined;
  const { unit, amount } = value as { readonly unit?: unknown; readonly amount?: unknown };
  const isWorking =
    Object.keys(value).sort().join() === "amount,unit" &&
    (unit === "ms" || unit === "days") &&
    typeof amount === "number" &&
    Number.isFinite(amount) &&
    amount > 0;
  if (!isWorking)
    throw invalidBody(
      `${name} is a whole number of milliseconds, or { "unit": "ms" | "days", "amount": a number above 0 }`,
    );
  // milliseconds are taken as sent: dividing them into minutes and back would round
  return unit === "days" ? workDays(amount) : Object.freeze({ ...workMin(1), amount });
}

/** A deadline in the body: a duration, or `"none"` for no deadline. */
const deadlineOf = (
  body: Readonly<Record<string, unknown>>,
  name: string,
): Milliseconds | WorkingDuration | Timeout | undefined =>
  body[name] === "none" ? Timeout.None : durationField(body, name);

/** An assignee as a reassignment names it: a person's text, or a declared group. */
type NamedAssignee = string | { readonly group: string };

/** `{ "group": "<id>" }` and nothing beside it: an organisation would be an override of the pause's own. */
const isGroup = (one: unknown): one is { readonly group: string } =>
  typeof one === "object" &&
  one !== null &&
  Object.keys(one).join() === "group" &&
  typeof Reflect.get(one, "group") === "string";

/** The assignees of a reassignment, or absent. */
function assigneesField(
  body: Readonly<Record<string, unknown>>,
): readonly NamedAssignee[] | undefined {
  const { assignees } = body;
  if (assignees === undefined) return undefined;
  const isNamed = (one: unknown): one is NamedAssignee => typeof one === "string" || isGroup(one);
  if (!Array.isArray(assignees) || !assignees.every(isNamed))
    throw invalidBody('assignees is a list of text and { "group": text }');
  return assignees;
}

/** The groups a reassignment names, for its audit entries; a person is never named there. */
// Stryker disable next-line ArrayDeclaration: groupsOf ignores string elements, so ["Stryker was here"] yields {}
function groupsOf(assignees: readonly NamedAssignee[] = []): ChangeTarget {
  const assigneeGroups = assignees.flatMap((one) => (typeof one === "string" ? [] : [one.group]));
  return assigneeGroups.length === 0
    ? {}
    : { assigneeGroups, assigneeGroupCount: assigneeGroups.length };
}

async function reassign(context: RouteContext): Promise<Change> {
  const keys = ["assignees", "target", "channel", "timeout", "reason", "dryRun", "anyAssignee"];
  const { body, tenant } = await changeOf(context, keys);
  const { app } = context;
  const pauseId = pathValue(context, "pauseId");
  const assignees = assigneesField(body);
  const about = groupsOf(assignees);
  const asked = given({
    assignees,
    timeout: durationField(body, "timeout"),
    target: textField(body, "target"),
    channel: textField(body, "channel"),
    reason: textField(body, "reason"),
  });
  const isDryRun = flagField(body, "dryRun") === true;
  const override = await overrideOf(context, body, pauseId, tenant);
  const caller = callerOf(context, tenant, override);
  const run = isDryRun
    ? () => pauseDryRun(app, pauseId, tenant, asked)
    : () => app.reassignPause({ pauseId, ...asked }, caller);
  return ofPause(pauseId, tenant, run, { isDryRun, about, override });
}

async function timeout(context: RouteContext): Promise<Change> {
  const { body, tenant } = await changeOf(context, [
    "timeout",
    "clear",
    "reason",
    "dryRun",
    "anyAssignee",
  ]);
  const { app } = context;
  const pauseId = pathValue(context, "pauseId");
  const isCleared = flagField(body, "clear") === true;
  if (isCleared === (body.timeout !== undefined))
    throw invalidBody("name a timeout, or clear: true, one of them");
  const asked = {
    timeout: deadlineOf(body, "timeout") ?? Timeout.None,
    ...given({ reason: textField(body, "reason") }),
  };
  const isDryRun = flagField(body, "dryRun") === true;
  const override = await overrideOf(context, body, pauseId, tenant);
  const caller = callerOf(context, tenant, override);
  const run = isDryRun
    ? () => pauseDryRun(app, pauseId, tenant, asked)
    : () => app.setPauseTimeout({ pauseId, ...asked }, caller);
  return ofPause(pauseId, tenant, run, { isDryRun, override });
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
