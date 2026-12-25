import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";

/**
 * The slot key of a run an operator started (#1615, `app.triggerScheduleNow`): it is of no slot, so it ends with the digest of the
 * operator's key, for which there is one run, or with the run's own id.
 */
export const manualSlotKeyOf = (application: string, schedule: string, id: string): string =>
  `${application}:${schedule}:manual:${id}`;

/** Whether the row's slot key is of its own id: no other call can come to this root by it. */
export const isOwnManualSlot = ({
  scheduleSlotKey,
  executionId,
}: Pick<QueuedRootExecution, "scheduleSlotKey" | "executionId">): boolean =>
  scheduleSlotKey?.endsWith(`:manual:${executionId}`) === true;
