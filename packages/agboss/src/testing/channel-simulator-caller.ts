import type { PauseActor } from "../channels/pause-contexts.js";
import { pauseTargetOf } from "../channels/pause-targets.js";
import type { Class } from "../components/injection.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { PauseRespondent } from "../pause/respondent.js";
import type { TestApp } from "./test-app.js";

/**
 * Who calls `resume`, `reassignPause` and `setPauseTimeout` for a card (#1622): the pause's tenant,
 * and — by its target's respondent — the thread owner or the verified actor.
 */
export interface Caller {
  readonly tenantId: string;
  readonly ownerId?: string | undefined;
  readonly actor?: PauseActor | undefined;
}

/** A pause-calling method of the app, as the simulator calls it: the request and the caller, both untyped. */
export type PauseCall = (request: unknown, caller: unknown) => Promise<unknown>;

/** The tenant of the pause: one lookup by its id, over every tenant. */
async function tenantOf(app: TestApp, pauseId: string): Promise<string> {
  const list = app.listPauses as unknown as (query: unknown) => Promise<{
    readonly items: readonly { readonly tenantId: string }[];
  }>;
  const page = await list.call(app, { allTenants: true, pauseId, includePauseIds: true });
  return page.items[0]?.tenantId ?? "default";
}

export async function callerOf(
  app: TestApp,
  pauseId: string,
  target: Class | undefined,
  actor: PauseActor | undefined,
): Promise<Caller> {
  const tenantId = await tenantOf(app, pauseId);
  const respondent = target === undefined ? undefined : pauseTargetOf(target)?.options.respondent;
  if (respondent === PauseRespondent.Owner) return { tenantId, ownerId: actor?.id };
  return { tenantId, ...(actor === undefined ? {} : { actor }) };
}

/** The pause as the store holds it: its reminder and deadline. */
export async function recordOf(app: TestApp, pauseId: string): Promise<PauseRecord | undefined> {
  return await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndPauseId(await tenantOf(app, pauseId), pauseId);
}
