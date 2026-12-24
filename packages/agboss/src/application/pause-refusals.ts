import type { PauseRecord } from "../infrastructure/pause-record.js";
import { WakeRefusalKind, WakeRefusalReason } from "../infrastructure/wake-refusals.js";
import type { WakeRefuser } from "./wake-refuser.js";

/** The work of a pause a timer looks at, by the instant that makes it due: what a refusal of it is bound to (#786). */
const DUE_BY = {
  [WakeRefusalKind.Expiry]: "expiresAt",
  [WakeRefusalKind.Reminder]: "remindAt",
  [WakeRefusalKind.Poll]: "nextPollAt",
  [WakeRefusalKind.Resend]: "askedAt",
} as const;

/** Keeps that a timer's look left the due work `kind` of `pause` undone; `Incompatible`: another build may do it. */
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
    if (reason === WakeRefusalReason.Incompatible)
      await refuser.leftByBuild(row, String(version), reason);
    else await refuser.failed(row, reason);
  };
