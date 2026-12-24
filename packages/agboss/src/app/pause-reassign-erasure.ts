import { SYSTEM_ERASURE_ACTOR } from "./erase-system-actor.js";
import { assertNotHeld } from "./external-pause.js";
import { assertNotInFirstSend, ownTargetOf } from "./pause-reassign-support.js";
import { assertPauseOpen } from "./pause-closed.js";
import { pauseOf } from "./resume.js";
import { planOf } from "./pause-reassign-plan.js";
import type { ReplacementSends } from "./channel-decision.js";
import { appliedReassignment, type ReassignParts } from "./pause-reassignment.js";

/** Why: no personal data, no id. */
const ERASURE_REASON = "erasure: sole assignee anonymised";

/** What a reassignment needs, from what a workflow's replacements are sent with. */
const reassignPartsOf = (sends: ReplacementSends): ReassignParts => ({
  pauses: sends.pauses,
  clock: sends.clock,
  deps: sends.deps,
  decide: sends.decide,
  owned: sends.resumeParts.owned,
  accepting: sends.resumeParts.accepting,
  leases: sends.resumeParts.leases,
});

/** What an erasure asks of one pause: the one assignee it moves to, in the pause's tenant. */
export interface ErasureReassignment {
  readonly tenantId: string;
  readonly pauseId: string;
  readonly assignee: string;
}

/**
 * The reassignment an actor's erasure makes (#1471, Decision 136): an open pause whose only assignee was the erased
 * actor moves to `assignee` — the same target and channel — as the system actor `system:erasure`, with no `actorOf`
 * check and no `permitReassign` of the target: nobody could answer it otherwise. Every other guard of
 * `app.reassignPause` holds (held tree, closed pause, first send, the plan's limits, the store's one transaction).
 * An internal seam, never the public `app.reassignPause`.
 */
export const reassignForErasureOf =
  (sends: ReplacementSends) =>
  async (given: ErasureReassignment): Promise<void> => {
    const parts = reassignPartsOf(sends);
    parts.accepting();
    const pause = await pauseOf(parts.pauses, given, given.tenantId);
    await assertNotHeld(parts.leases, {
      tenantId: given.tenantId,
      rootExecutionId: pause.rootExecutionId,
    });
    await assertPauseOpen(parts, pause);
    const from = ownTargetOf(parts.deps, pause);
    assertNotInFirstSend(pause, from);
    const plan = await planOf(parts, pause, from, {
      // the erased person's place is the new one's; the groups the pause is for stay
      assignees: [given.assignee, ...(pause.assigneeGroups ?? []).map((group) => ({ group }))],
      reason: ERASURE_REASON,
      actor: { id: SYSTEM_ERASURE_ACTOR },
      isExpiry: false,
    });
    await appliedReassignment(parts, { pause, plan });
  };
