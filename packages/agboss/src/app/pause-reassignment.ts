import { assignmentOf } from "../channels/pause-assignment.js";
import { copyOfOptional } from "../infrastructure/instants.js";
import { assertNotHeld } from "./external-pause.js";
import type { ExecutionLeases } from "./execution-leases.js";
import { definedFields } from "../core/defined-fields.js";
import { checked } from "./reassign-request.js";
import {
  assertNotInFirstSend,
  maskedReason,
  ownTargetOf,
  refusedReassignment,
} from "./pause-reassign-support.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import type { PauseReassignment, ReassignPauseRequest } from "./reassign-types.js";
import { withinChange } from "../core/made-change.js";
import { checkedCallers } from "../flow/context/context-values.js";
import { namedTenantId } from "../flow/context/tenant-context.js";
import type { Clock } from "../infrastructure/clock.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { pauseKeyOf, type PauseRecord } from "../infrastructure/pause-record.js";
import { noticesWritten, recipientsIn } from "../pause/index.js";
import { pauseTallyOf } from "../pause/pause-tally.js";
import { reassignedPause } from "../infrastructure/pause-replacement.js";
import type { AppDeps } from "./app-deps.js";
import type { ChannelDecision } from "./channel-decision.js";
import { errorNamesOf } from "./error-names.js";
import { toldReassigned } from "./pause-change-events.js";
import { assertPauseOpen } from "./pause-closed.js";
import type { AnswerParts } from "./resume.js";
import { actorOf, pauseOf } from "./resume.js";
import { anyAssigneeOf } from "./answer-assignee.js";
import { assertReassignPermitted } from "./answer-permit.js";
import type { PauseTarget } from "../flow/runtime/pause-channel.js";
import { namedClassesOf } from "./pause-reassign-names.js";
import { planOf, type ReassignPlan } from "./pause-reassign-plan.js";
import { sendReplacement } from "./pause-resend.js";
import type { AnyTenantApp, PauseCallerOptions } from "./types.js";

/**
 * `app.reassignPause` (#946, Q5): an operator moves an open pause to other addressees — the same
 * channel, asked again with a new pause id, `ChannelAsk.assignees` and `ChannelAsk.replaces`. Who may:
 * as an answer (`actor` for a delegate's pause, the thread's `ownerId` for its owner's), and the
 * target's `permitReassign` when it has one (fail closed: only `true` permits). The new pause's
 * chain of custody is the old one's and a `reassigned` entry: who, when, to whom, why (the reason
 * masked by the pause's own workflow's PII policy before it is kept). A closed
 * pause, or one past its deadline, is `PauseError.Closed` — judged at the instant of the write, in the
 * store's one transaction, which makes the old pause `Cancelled / Reassigned`, the replacement
 * `Pending` with the old deadline, and writes the old pause's `closed (Reassigned)` notices: of two
 * reassignments, or a reassignment and an answer, exactly one wins. After the transaction the call
 * asks the channel in the pause's frame and marks the replacement sent; a call that dies, or whose
 * channel fails, between the two leaves it unsent for the re-send look (`pause-resend-look.ts`):
 * `send` is at-least-once, as a step's re-entry after a crash already is. No order is imposed on the
 * channel's two notices (Q12). The new id goes to the channel only: never to the caller, a log or a
 * listener without `includePauseIds`. No lease is taken, no tree moves, the agent does not run again.
 */

/** What a reassignment needs from the workflow's app. */
export interface ReassignParts extends Pick<AnswerParts, "owned"> {
  readonly pauses: PausedExecutionRepository;
  readonly clock: Clock;
  /** Throws `ApplicationStoppingError` once `app.close()` began. */
  readonly accepting: () => void;
  /** The workflow's deps: its channels and who hears of the pause's changes (#940). */
  readonly deps: AppDeps;
  readonly decide: ChannelDecision;
  /** The tree's marks: a pause of a tree the framework holds is not moved (#1458). */
  readonly leases?: Pick<ExecutionLeases, "pauseOf"> | undefined;
}

export { resendOf } from "./pause-resend.js";
export { replacementSendsOf } from "./channel-decision.js";

/**
 * `app.reassignPause` of one workflow's app. The store's one transaction decides: it applies only
 * while the pause is `Pending`, its deadline is after the instant of the write and its chain holds
 * fewer reassignments than the limit allows. A call that lost it reads why (`PauseError.Closed` with
 * the reason of the close that won, `PauseError.EscalationLimitExceeded`). The send after a move is
 * told, never thrown: the reassignment is done, and the re-send look asks again.
 */
export const reassignPauseOf =
  (parts: ReassignParts): AnyTenantApp["reassignPause"] =>
  async (given, call: PauseCallerOptions = {}) => {
    parts.accepting();
    const tenantId = namedTenantId(call.tenantId);
    checkedCallers("PauseCallerOptions", { ...call, tenantId });
    const { anyAssignee } = anyAssigneeOf("PauseCallerOptions", call);
    const request = checked(given);
    const pause = await pauseOf(parts.pauses, request, tenantId);
    await assertNotHeld(parts.leases, { tenantId, rootExecutionId: pause.rootExecutionId });
    const actor = await actorOf(parts, pause, call);
    await assertPauseOpen(parts, pause);
    const from = ownTargetOf(parts.deps, pause);
    assertNotInFirstSend(pause, from);
    const plan = await permittedPlan(parts, { pause, request, actor, anyAssignee }, from);
    return appliedReassignment(parts, { pause, plan });
  };

/** The plan written in the store's one transaction and told to whoever listens; the replacement asked of its channel. */
export async function appliedReassignment(
  parts: ReassignParts,
  planned: { readonly pause: PauseRecord; readonly plan: ReassignPlan },
): Promise<PauseReassignment> {
  const { pause, plan } = planned;
  // the write is judged at this instant, after every read above (#1148)
  const at = parts.clock.now();
  const changed = await parts.pauses.reassignByTenantIdAndPauseId(
    pause.tenantId,
    pause.pauseId,
    plan.change,
    at,
    recipientsIn(parts.deps.pause, pause),
  );
  if (changed === undefined)
    throw await refusedReassignment(parts, pause, plan.limits.maxReassignments);
  noticesWritten(parts.deps.pause);
  // counted once, by the call whose transaction won
  if (!plan.isInPlace)
    pauseTallyOf(parts.deps.pause)?.closed(reassignedPause(pause, changed.pauseId, at));
  pauseTallyOf(parts.deps.pause)?.reassigned(changed);
  // the pause has moved: whatever fails from here on, it stays moved (#1626)
  await withinChange(async () => {
    await toldReassigned(parts.deps, pause, changed);
    if (!plan.isInPlace) await sentAfter(parts, changed);
  });
  return reassignedAnswer(pause.tenantId, changed);
}

/** What a reassignment tells its caller: where the pause waits now. */
function reassignedAnswer(tenantId: string, changed: PauseRecord): PauseReassignment {
  return {
    pauseKey: pauseKeyOf(tenantId, changed.pauseId),
    target: changed.target,
    ...definedFields({
      channel: changed.channel,
      ...assignmentOf(changed),
      expiresAt: copyOfOptional(changed.expiresAt),
    }),
  };
}

/** The plan of the call, once the pause's own target and, for a move to another target, the destination permit it. */
async function permittedPlan(
  parts: ReassignParts,
  call: {
    readonly pause: PauseRecord;
    readonly request: ReassignPauseRequest;
    readonly actor: PauseActor | undefined;
    readonly anyAssignee?: true | undefined;
  },
  from: PauseTarget,
): Promise<ReassignPlan> {
  const { pause, actor } = call;
  // a name an operator typed is the class it names, from here on (the hooks of the targets read classes)
  const { target, channel } = namedClassesOf(parts.deps, pause, call.request);
  const request = { ...call.request, target, channel };
  // the reason is kept in the pause's chain of custody: masked by the pause's own workflow's policy
  const reason = await maskedReason(parts.deps, pause, request.reason);
  const asked = {
    actor,
    anyAssignee: call.anyAssignee,
    assignees: request.assignees,
    anyOrg: request.anyOrg,
    reason,
    toTarget: request.target,
    toChannel: request.channel,
    timeout: request.timeout,
  };
  // before any hook of the destination runs: who may move the pause is the pause's own target's call
  await assertReassignPermitted(parts.deps, pause, asked);
  const plan = await planOf(parts, pause, from, {
    target: request.target,
    channel: request.channel,
    assignees: request.assignees,
    anyOrg: request.anyOrg,
    timeout: request.timeout,
    reason,
    actor,
    isExpiry: false,
  });
  // a pause moved to another target is also the destination's to permit
  if (plan.target !== from) await assertReassignPermitted(parts.deps, pause, asked, plan.target);
  return plan;
}

/** Asks the channel of the replacement; a failure is logged (never the id) and left to the re-send look. */
async function sentAfter(parts: ReassignParts, replacement: PauseRecord): Promise<void> {
  try {
    await sendReplacement(parts, replacement);
  } catch (error) {
    const text = `the new send of a reassigned pause of execution ${replacement.rootExecutionId} failed (${errorNamesOf(error)}); the re-send look asks again`;
    parts.deps.log.warn("pause.reassign-send-failed", text, {
      tenantId: replacement.tenantId,
      executionId: replacement.rootExecutionId,
    });
  }
}
