import { interruptDryRun } from "./dry-run.js";
import { changeOf, flagField, ownerFields, textField } from "./mutation-input.js";
import type { Route, RouteContext } from "./route-types.js";

/** The routes that act on a thread (#1626): what an `operator` may do. The actor is always the principal's. */

const OWNER = ["ownerId", "anyOwner", "reason"] as const;

/** `cancel` and `stop`: `dryRun` says what would be affected and writes nothing. */
const interrupt =
  (kind: "cancel" | "stop") =>
  async (context: RouteContext): Promise<unknown> => {
    const { body, tenantId } = await changeOf(context, [
      ...OWNER,
      "dryRun",
      ...(kind === "stop" ? ["mode"] : []),
    ]);
    const threadId = context.params.threadId as string;
    if (flagField(body, "dryRun") === true) return interruptDryRun(context.app, threadId, tenantId);
    const options = { ...ownerFields(body), tenantId, actor: context.principal.actor };
    if (kind === "cancel") return context.app.cancel(threadId, options);
    const mode = textField(body, "mode");
    return context.app.stop(threadId, {
      ...options,
      ...(mode === undefined ? {} : { mode: mode as never }),
    });
  };

async function pause(context: RouteContext): Promise<unknown> {
  const { body, tenantId } = await changeOf(context, [...OWNER, "mode"]);
  const mode = textField(body, "mode");
  return context.app.pause(context.params.threadId as string, {
    ...ownerFields(body),
    ...(mode === undefined ? {} : { mode: mode as never }),
    tenantId,
    actor: context.principal.actor,
  });
}

async function unpause(context: RouteContext): Promise<unknown> {
  const { body, tenantId } = await changeOf(context, [...OWNER, "includeRecord"]);
  const includeRecord = flagField(body, "includeRecord");
  return context.app.unpause(context.params.threadId as string, {
    ...ownerFields(body),
    ...(includeRecord === undefined ? {} : { includeRecord }),
    tenantId,
    actor: context.principal.actor,
  });
}

async function steer(context: RouteContext): Promise<unknown> {
  const { body, tenantId } = await changeOf(context, [
    "ownerId",
    "instruction",
    "agent",
    "unpause",
  ]);
  const {
    ownerId,
    agent,
    unpause: lift,
  } = {
    ownerId: textField(body, "ownerId"),
    agent: textField(body, "agent"),
    unpause: flagField(body, "unpause"),
  };
  return context.app.steer(context.params.threadId as string, {
    tenantId,
    actor: context.principal.actor,
    instruction: textField(body, "instruction") ?? "",
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(agent === undefined ? {} : { agent }),
    ...(lift === undefined ? {} : { unpause: lift }),
  });
}

export const THREAD_ROUTES: readonly Route[] = [
  {
    method: "POST",
    path: "/threads/:threadId/cancel",
    capability: "operate",
    audit: "threads.cancel",
    handle: interrupt("cancel"),
  },
  {
    method: "POST",
    path: "/threads/:threadId/stop",
    capability: "operate",
    audit: "threads.stop",
    handle: interrupt("stop"),
  },
  {
    method: "POST",
    path: "/threads/:threadId/pause",
    capability: "operate",
    audit: "threads.pause",
    handle: pause,
  },
  {
    method: "POST",
    path: "/threads/:threadId/unpause",
    capability: "operate",
    audit: "threads.unpause",
    handle: unpause,
  },
  {
    method: "POST",
    path: "/threads/:threadId/steer",
    capability: "operate",
    audit: "threads.steer",
    handle: steer,
  },
];
