import { PauseStatus } from "../../infrastructure/pause-record.js";
import type { AnyTenantApp } from "../../app/types.js";
import { ThreadStatus } from "../../turns/status-transition.js";
import { ControlPlaneRefusal } from "./refusal.js";

/** What a `dryRun` of a change reports (#1626): the thing as it is and what the call would do; nothing is written. */

/** What `dryRun` of an interrupt says: the thread's status history decides. */
const WOULD_AFFECT: ReadonlyMap<ThreadStatus, "running" | "paused"> = new Map([
  [ThreadStatus.Running, "running"],
  [ThreadStatus.Pausing, "running"],
  [ThreadStatus.Paused, "paused"],
  [ThreadStatus.ExternallyPaused, "paused"],
  [ThreadStatus.DualPaused, "paused"],
]);

/** A thread interrupt that would run: nothing is marked. */
export async function interruptDryRun(
  app: AnyTenantApp,
  threadId: string,
  tenantId: string,
): Promise<unknown> {
  const history = await app.getStatusHistory(threadId, { tenantId });
  const last = history.at(-1);
  const wouldAffect = (last === undefined ? undefined : WOULD_AFFECT.get(last.toStatus)) ?? "none";
  return { dryRun: true, threadId, tenantId, wouldAffect };
}

/** A change of an open pause that would run: the pause as it is, and what the request would change. */
export async function pauseDryRun(
  app: AnyTenantApp,
  pauseId: string,
  tenantId: string,
  wouldChange: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const page = await app.listPauses({
    tenantId,
    pauseId,
    includePauseIds: true,
    status: PauseStatus.Pending,
    limit: 1,
  });
  const [pause] = page.items;
  if (pause === undefined)
    throw new ControlPlaneRefusal(409, "pause.closed", "no open pause has this id in this tenant");
  return {
    dryRun: true,
    pauseKey: pause.pauseKey,
    tenantId: pause.tenantId,
    target: pause.target,
    ...(pause.channel === undefined ? {} : { channel: pause.channel }),
    ...(pause.assignees === undefined ? {} : { assignees: pause.assignees }),
    ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt }),
    wouldChange,
  };
}
