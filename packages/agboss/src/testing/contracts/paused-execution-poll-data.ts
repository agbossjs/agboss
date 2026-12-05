import { expect } from "vitest";
import type {
  PausedExecutionRepository,
  PauseRecord,
} from "../../infrastructure/paused-execution.repository.js";
import { pauseOf, RECIPIENTS } from "./paused-execution-data.js";

/** What the cases of the poll of a pause share (#1492): minutes of one hour, a polled pause, a claim, a read. */
export type Store = PausedExecutionRepository;

export const minute = (n: number): Date =>
  new Date(`2026-01-05T11:${String(n).padStart(2, "0")}:00.000Z`);
export const ids = (pauses: readonly PauseRecord[]): readonly string[] =>
  pauses.map((pause) => `${pause.tenantId}/${pause.pauseId}`);
export const keyOf = (id: string): string => `run-1:s:1:${id}`;
export const DEFAULT = "default";

/** A sent pause `id` of `tenant`, its first poll due at minute `due`, no deadline. */
export async function polled(
  store: Store,
  id: string,
  due: number,
  tenant = DEFAULT,
  ref?: string,
): Promise<void> {
  await store.findOrCreateByStepKey({ ...pauseOf(id, keyOf(id)), tenantId: tenant });
  await store.markSentByTenantIdAndPauseId(tenant, id, RECIPIENTS, ref, minute(due));
}

export const claim = (
  store: Store,
  id: string,
  at: number,
  until: number,
  token: string,
): Promise<PauseRecord | undefined> =>
  store.claimPoll(DEFAULT, id, minute(at), minute(until), token);

export const read = async (store: Store, id: string, tenant = DEFAULT): Promise<PauseRecord> => {
  const found = await store.findByTenantIdAndPauseId(tenant, id);
  if (found === undefined) return expect.fail(`pause ${id} is found`);
  return found;
};
