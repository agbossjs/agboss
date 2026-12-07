import type { PauseNoticeFacts, PauseNoticeKind, PauseRecipients } from "../pause-notices.js";
import { onceNotices } from "../pause-transitions.js";
import type { ReassignRows } from "./sqlite-pause-reassign.js";

/** The notice a pause is given once: its kind, the facts, when, and to whom. */
export interface OnceNotice {
  readonly kind: PauseNoticeKind;
  readonly facts: PauseNoticeFacts;
  readonly at: Date;
  readonly recipients: PauseRecipients;
}

/**
 * One transaction: the pause read, its notices of the kind planned, and appended unless it has one of that kind
 * already — `true` when a notice was written.
 */
export function noticedOnceIn(
  rows: ReassignRows,
  target: { readonly tenantId: string; readonly pauseId: string },
  once: OnceNotice,
): boolean {
  const { tenantId, pauseId } = target;
  return rows.connection.transaction(() => {
    const pause = rows.pauses.findById(tenantId, pauseId);
    if (pause === undefined) return false;
    // planned even when it is not written: an Invalid Date is refused either way
    const notices = onceNotices(pause, once.kind, once.facts, once.at, once.recipients);
    if (rows.notices.hasNoticeOf(tenantId, pauseId, once.kind)) return false;
    rows.notices.append(pause, notices);
    return notices.length > 0;
  });
}
