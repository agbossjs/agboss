import { gauge, type MetricSpec } from "./metric-spec.js";

/** Pause-mailbox delivery gauge specs split from `metric-catalog.ts`. */
export const NOTICE_METRICS = {
  noticesWaiting: gauge(
    "agboss.cluster.pauses.notices.waiting",
    "{mailbox}",
    "Pause mailboxes with notices waiting for delivery, over the whole application (aggregate with max)",
  ),
  noticesDead: gauge(
    "agboss.cluster.pauses.notices.dead",
    "{mailbox}",
    "Pause mailboxes set aside after their delivery kept failing, over the whole application (aggregate with max)",
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
