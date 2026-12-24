import { PauseNoticeKind, NO_RECIPIENTS } from "../../infrastructure/pause-notices.js";
import { PauseResolution, type PauseRecord } from "../../infrastructure/pause-record.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import { hours, minutes, seconds } from "../../units/index.js";
import { TEST_START } from "../clock.js";
import { DECIDED_ANSWER, pauseOf } from "./paused-execution-data.js";
import type { PausePlan, TreePlan } from "./wake-demand-data.js";

/** The pauses and notices of the planted trees (#786), and the time every planted row is old or fresh by. */

/** Between what is old and what is fresh: longer than a lease, a claim of a root and the wait of an unsent replacement. */
export const WAIT = minutes(10);
const START = new Date(TEST_START).getTime();
const NOW = START + WAIT;
/** Before now and after now, on either side of every wait the looks have. */
const DUE = new Date(START + minutes(5));
const LATER = new Date(NOW + hours(24));

interface PauseStores {
  readonly pausedExecutions: PausedExecutionRepository;
}

export const threadOf = (tree: TreePlan): string => `thread-${tree.id}`;

const timeOf = (time: PausePlan["expiry"]): Date | undefined =>
  time === "none" ? undefined : time === "due" ? DUE : LATER;

/** The pause as its step opened it. */
function openedPause(tree: TreePlan, plan: PausePlan): PauseRecord {
  const expiresAt = timeOf(plan.expiry);
  const remindAt = timeOf(plan.reminder);
  const isReplacement = plan.resend !== "none";
  return {
    ...pauseOf(`pause-${tree.id}`, `${tree.id}:clerk-agent:1:call-1`),
    tenantId: tree.tenantId,
    threadId: threadOf(tree),
    rootExecutionId: tree.id,
    executionId: tree.id,
    workflow: tree.workflow,
    // unsent and no replacement: its step sends it again when it is entered again, no look does
    // and one that was never sent tells nobody
    isSent: plan.resend === "sent" || (!isReplacement && plan.notice !== "none"),
    askedAt: new Date(plan.resend === "fresh" ? NOW - seconds(10) : START),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(remindAt === undefined ? {} : { remindAt }),
    ...(isReplacement ? { reassignedFrom: `before-${tree.id}` } : {}),
    ...(plan.poll === "none" ? {} : { nextPollAt: plan.poll === "future" ? LATER : DUE }),
    ...(plan.poll === "claimed" ? { pollClaimedUntil: LATER, pollClaimToken: "claim-1" } : {}),
  };
}

async function plantNotice(
  { pausedExecutions: pauses }: PauseStores,
  tree: TreePlan,
  notice: PausePlan["notice"],
): Promise<void> {
  if (notice === "none") return;
  const at = new Date(START);
  const { tenantId } = tree;
  // a mailbox of its own: a claim takes this one and no other tree's
  const listener = `listener-${tree.id}`;
  await pauses.noticeOnceByTenantIdAndPauseId(
    tenantId,
    `pause-${tree.id}`,
    PauseNoticeKind.Expiring,
    {},
    at,
    { listeners: [listener] },
  );
  if (notice === "due") return;
  const claimFor = notice === "claimed" ? hours(24) : seconds(30);
  const [claim] = await pauses.claimNoticesDue(at, 1, claimFor, [`listener:${listener}`]);
  if (claim === undefined) throw new Error(`the notice of ${tree.id} was not claimed`);
  if (notice === "later") await pauses.retryNotice(claim, LATER, "the receiver is down");
  if (notice === "dead") await pauses.setAsideNotices(claim, at, "the receiver refused it");
  if (notice === "delivered") await pauses.ackNotice(claim, at);
}

/** Plants a tree's pause with its notice, through the pause store's own operations. */
export async function plantPause(
  stores: PauseStores,
  tree: TreePlan,
  plan: PausePlan,
): Promise<void> {
  const pauses = stores.pausedExecutions;
  const { tenantId } = tree;
  const id = `pause-${tree.id}`;
  const at = new Date(START);
  await pauses.findOrCreateByStepKey(openedPause(tree, plan));
  if (plan.status === "resolved" || plan.status === "taken")
    await pauses.resolveByTenantIdAndPauseId(tenantId, id, DECIDED_ANSWER, at, NO_RECIPIENTS);
  if (plan.status === "taken") await pauses.markTakenByTenantIdAndPauseId(tenantId, id);
  if (plan.status === "cancelled")
    await pauses.cancelByTenantIdAndPauseId(
      tenantId,
      id,
      PauseResolution.Cancelled,
      at,
      NO_RECIPIENTS,
    );
  await plantNotice(stores, tree, plan.notice);
}
