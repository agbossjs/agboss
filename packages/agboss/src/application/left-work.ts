import type { ErasureLeft } from "../app/erase-data.js";
import type { ErasureJob } from "../infrastructure/execution-erasure.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { WakeRefusalKind, WakeRefusalReason } from "../infrastructure/wake-refusals.js";
import type { WakeRefuser } from "./wake-refuser.js";

/**
 * What a worker's looks leave undone, as refusals (#786): of a pause, a claimed root, an erasure. Only what was tried and failed
 * is refused for every pool; what is not this instance's to do is refused for its own build alone, because a store may be shared
 * with another application, or another build may have what this one lacks.
 */

/** The work of a pause a timer looks at, by the instant that makes it due: what a refusal of it is bound to. */
const DUE_BY = {
  [WakeRefusalKind.Expiry]: "expiresAt",
  [WakeRefusalKind.Reminder]: "remindAt",
  [WakeRefusalKind.Poll]: "nextPollAt",
  [WakeRefusalKind.Resend]: "askedAt",
} as const;

/** Keeps that a timer's look left the due work `kind` of `pause` undone; every reason but `Failed`: another build may do it. */
export type LeavePause = (
  pause: PauseRecord,
  kind: keyof typeof DUE_BY,
  reason: WakeRefusalReason,
) => Promise<void>;

export const leavePauseOf =
  (refuser: WakeRefuser | undefined): LeavePause =>
  async (pause, kind, reason) => {
    const { tenantId, pauseId, rootExecutionId } = pause;
    const row = { kind, tenantId, rowId: pauseId, rootExecutionId };
    const version = pause[DUE_BY[kind]]?.getTime();
    if (refuser === undefined || version === undefined) return;
    if (reason === WakeRefusalReason.Failed) await refuser.failed(row, reason);
    else await refuser.leftByBuild(row, String(version), reason);
  };

/** Keeps that a root this instance claimed could not be run; `Blocked`: this instance cannot open its payload. */
export const leaveRootOf =
  (refuser: WakeRefuser | undefined) =>
  async (
    { tenantId, executionId }: QueuedRootExecution,
    reason: WakeRefusalReason,
  ): Promise<void> => {
    const kind = WakeRefusalKind.QueuedRoot;
    const row = { kind, tenantId, rowId: executionId, rootExecutionId: executionId };
    if (reason === WakeRefusalReason.Blocked) await refuser?.blockedHere(row);
    else await refuser?.failed(row, reason);
  };

/** Keeps that a look left an erasure unfinished. */
export const leaveErasureOf =
  (refuser: WakeRefuser | undefined) =>
  async (
    { jobId, selector: { tenantId } }: ErasureJob,
    { reason, isKeyMissing, wait }: ErasureLeft,
  ): Promise<void> => {
    const row = { kind: WakeRefusalKind.Erasure, tenantId, rowId: jobId, rootExecutionId: "" };
    if (isKeyMissing === true) await refuser?.blockedHere(row);
    else await refuser?.failed(row, reason, wait);
  };
