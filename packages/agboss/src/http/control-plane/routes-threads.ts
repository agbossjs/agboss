import type { PauseActor } from "../../channels/pause-contexts.js";
import { bodyOf } from "./body.js";
import { interruptDryRun } from "./dry-run.js";
import {
  changeOf,
  flagField,
  given,
  modeField,
  ownerFields,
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
import { namedTenantOf } from "./scope.js";

/** The routes that act on a thread (#1626): what an `operator` may do. The actor is always the principal's. */

const OWNER = ["ownerId", "anyOwner", "reason"] as const;

/** Who asks, and where: the principal, in the tenant the request names. */
const callerOf = (
  context: RouteContext,
  tenant: NamedTenant,
): NamedTenant & { readonly actor: PauseActor } => ({ ...tenant, actor: context.principal.actor });

/** The change of the path's thread that `run` makes, named in the audit by `target`. */
const ofThread = (
  target: ChangeTarget & { readonly threadId: string },
  tenant: NamedTenant,
  run: Change["run"],
  isDryRun = false,
): Change => ({ ...tenant, target, isDryRun, run });

/** Whether the caller asked to override thread ownership, recorded in the audit target. */
const anyOwnerTarget = (body: Readonly<Record<string, unknown>>): { readonly anyOwner?: true } =>
  flagField(body, "anyOwner") === true ? { anyOwner: true } : {};

/** Reads a thread mutation body, noting `threadId` and validated `anyOwner: true` before tenant or field checks can refuse. */
async function threadChangeOf(
  context: RouteContext,
  keys: readonly string[],
): Promise<{
  readonly threadId: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly tenant: NamedTenant;
}> {
  const threadId = pathValue(context, "threadId");
  context.noteTarget?.({ threadId });
  const body = await bodyOf(context.req, context.maxBody, ["tenantId", ...keys]);
  if (body.anyOwner === true) context.noteTarget?.({ anyOwner: true });
  return { threadId, body, tenant: namedTenantOf(context, textField(body, "tenantId")) };
}

/**
 * `cancel` and `stop`: `dryRun` says what would be affected and writes nothing. Its body is read and refused as the change's
 * is; whether the thread is the named owner's is the application's to say, and only the change asks it.
 */
const interrupt =
  (kind: "cancel" | "stop") =>
  async (context: RouteContext): Promise<Change> => {
    const keys = [...OWNER, "dryRun", ...(kind === "stop" ? ["mode"] : [])];
    const { threadId, body, tenant } = await threadChangeOf(context, keys);
    const { app } = context;
    const options = { ...ownerFields(body), ...modeField(body), ...callerOf(context, tenant) };
    const target = { threadId, ...modeField(body), ...anyOwnerTarget(body) };
    if (flagField(body, "dryRun") === true)
      return ofThread(target, tenant, () => interruptDryRun(app, threadId, tenant), true);
    return ofThread(target, tenant, () =>
      kind === "cancel" ? app.cancel(threadId, options) : app.stop(threadId, options),
    );
  };

async function pause(context: RouteContext): Promise<Change> {
  const { threadId, body, tenant } = await threadChangeOf(context, [...OWNER, "mode"]);
  const options = { ...ownerFields(body), ...modeField(body), ...callerOf(context, tenant) };
  const target = { threadId, ...modeField(body), ...anyOwnerTarget(body) };
  return ofThread(target, tenant, () => context.app.pause(threadId, options));
}

async function unpause(context: RouteContext): Promise<Change> {
  const { threadId, body, tenant } = await threadChangeOf(context, [...OWNER, "includeRecord"]);
  const options = {
    ...ownerFields(body),
    ...given({ includeRecord: flagField(body, "includeRecord") }),
    ...callerOf(context, tenant),
  };
  return ofThread({ threadId, ...anyOwnerTarget(body) }, tenant, () =>
    context.app.unpause(threadId, options),
  );
}

async function steer(context: RouteContext): Promise<Change> {
  const keys = ["ownerId", "instruction", "agent", "unpause"];
  const { body, tenant } = await changeOf(context, keys);
  const threadId = pathValue(context, "threadId");
  const options = {
    ...callerOf(context, tenant),
    instruction: textField(body, "instruction") ?? "",
    ...given({
      ownerId: textField(body, "ownerId"),
      agent: textField(body, "agent"),
      unpause: flagField(body, "unpause"),
    }),
  };
  const target = { threadId, ...(options.unpause === true ? { unpause: true } : {}) };
  return ofThread(target, tenant, () => context.app.steer(threadId, options));
}

export const THREAD_ROUTES: readonly ChangeRoute[] = [
  {
    method: "POST",
    path: "/threads/:threadId/cancel",
    capability: "operate",
    action: "threads.cancel",
    isEmergency: true,
    plan: interrupt("cancel"),
  },
  {
    method: "POST",
    path: "/threads/:threadId/stop",
    capability: "operate",
    action: "threads.stop",
    isEmergency: true,
    plan: interrupt("stop"),
  },
  {
    method: "POST",
    path: "/threads/:threadId/pause",
    capability: "operate",
    action: "threads.pause",
    isEmergency: true,
    plan: pause,
  },
  {
    method: "POST",
    path: "/threads/:threadId/unpause",
    capability: "operate",
    action: "threads.unpause",
    plan: unpause,
  },
  {
    method: "POST",
    path: "/threads/:threadId/steer",
    capability: "operate",
    action: "threads.steer",
    plan: steer,
  },
];
