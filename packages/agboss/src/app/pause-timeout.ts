import { assignmentOf } from "../channels/pause-assignment.js";
import { copyOf, isBefore, isDeadlineDue } from "../infrastructure/instants.js";
import { assertNotHeld } from "./external-pause.js";
import type { ExecutionLeases } from "./execution-leases.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { checkedCallers } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { instantAfter, reminderOf } from "../flow/runtime/pause-record-made.js";
import { checkedTimeout } from "../flow/runtime/pause-hooks.js";
import type { PauseTarget } from "../flow/runtime/pause.js";
import type { Clock } from "../infrastructure/clock.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { isSeenAs, seenOf } from "../infrastructure/pause-seen.js";
import type { PauseSeen } from "../infrastructure/pause-notices.js";
import { pauseKeyOf, PauseStatus, type PauseRecord } from "../infrastructure/pause-record.js";
import { noticesWritten, recipientsIn } from "../pause/index.js";
import { pauseTallyOf } from "../pause/pause-tally.js";
import { Timeout } from "../units/index.js";
import { definedFields } from "../core/defined-fields.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import { anyAssigneeOf } from "./answer-assignee.js";
import { assertDeadlineNotGuarded, assertTimeoutChangePermitted } from "./answer-permit.js";
import { targetOfPause } from "./answer-target.js";
import type { AppDeps } from "./app-deps.js";
import { calendarOfTarget } from "./pause-calendar.js";
import { toldTimeoutChanged } from "./pause-change-events.js";
import { pauseClosed } from "./pause-closed.js";
import { isReached, limitExceeded, limitsOf, timeoutChangesOf } from "./pause-limits.js";
import { assertNotInFirstSend, maskedReason } from "./pause-reassign-support.js";
import type { AnswerParts } from "./resume.js";
import { actorOf, pauseOf } from "./resume.js";
import { checked } from "./timeout-request.js";
import type { PauseTimeoutChangeResult, SetPauseTimeoutRequest } from "./timeout-types.js";
import type { AnyTenantApp, PauseCallerOptions } from "./types.js";

/**
 * `app.setPauseTimeout` (#1307, #942): an operator moves an open pause's deadline — later or earlier
 * — sets one, or takes it away (`Timeout.None`). Who may: as an answer (`actor` for a channel's
 * pause, the thread's `ownerId` for its owner's), and the target's `permitTimeoutChange` when it
 * has one (fail closed: only `true` permits, `PauseError.PermissionDenied` otherwise). The new
 * deadline is `now + timeout` (by the target's calendar for working time) — at least `seconds(1)`
 * from now, so never in the past; refused when it is past the deadline the pause was made under
 * (its run's, or a quorum's: `boundAt`; exactly that deadline is allowed) or the chain's
 * `escalationLimits` (`maxTotalTimeout`, `maxExtensions`: `PauseError.EscalationLimitExceeded`). A
 * closed pause, or one past its deadline, is `PauseError.Closed` — judged at the instant of the
 * write: a calendar that took seconds does not keep a deadline that passed meanwhile open (#1148). A
 * pause whose first send is still in flight is `PauseError.UpdateContended`: its channel would hear
 * of the change before it heard of the pause. The store applies the change atomically (its
 * compare-and-set over the deadline this call read, while the pause is open — the expiry look, an
 * answer and another change: one wins); the channel and the listeners are told `timeout-changed` in
 * the same transaction, once, by the winner. A call that loses the compare-and-set
 * `MAX_TIMEOUT_ATTEMPTS` (8) times in a row is `PauseError.UpdateContended` (`pause.update-contended`);
 * it changed nothing, retrying is safe. No lease is taken and no tree moves.
 */

/** What a timeout change needs from the workflow's app. */
export interface TimeoutParts extends Pick<AnswerParts, "owned"> {
  readonly pauses: PausedExecutionRepository;
  readonly clock: Clock;
  /** Throws `ApplicationStoppingError` once `app.close()` began. */
  readonly accepting: () => void;
  /** The workflow's deps: its targets (their calendar, `remindBefore`, limits and permit) and who hears of the change (#940). */
  readonly deps: AppDeps;
  /** The tree's marks: a pause of a tree the framework holds is not changed (#1458). */
  readonly leases?: Pick<ExecutionLeases, "pauseOf"> | undefined;
}

/** The pause open and not yet past its deadline, or why it is not. */
async function assertOpen(parts: TimeoutParts, pause: PauseRecord): Promise<void> {
  const isDue = isDeadlineDue(pause.expiresAt, parts.clock.now());
  if (pause.status !== PauseStatus.Pending || isDue)
    throw await pauseClosed(parts.pauses, pause, parts.clock.now());
}

/** The pause's target as its workflow has it now; `undefined`: it is gone (the permit then refuses). */
function targetOf(deps: AppDeps, pause: PauseRecord): PauseTarget | undefined {
  // prettier-ignore
  try {
    return targetOfPause(deps, pause);
  }
  // Stryker disable next-line BlockStatement: equivalent: an empty catch leaves the function with `undefined`, as its return does
  catch {
    return undefined;
  }
}

/**
 * How many times a timeout change reads and tries before it gives up with `PauseError.UpdateContended`.
 * A lost compare-and-set means another writer changed the deadline in the same instant; each retry
 * re-reads, so losing again needs yet another writer to win in between. Eight lost rounds in a row
 * is a hot pause, not a normal race (a handful of operators clicking together settle in two or three),
 * and an unbounded loop would hold the caller; a typed error lets it decide.
 */
export const MAX_TIMEOUT_ATTEMPTS = 8;

/**
 * `app.setPauseTimeout` of one workflow's app. The store's compare-and-set decides: the write applies
 * only over the deadline this call read. A call that lost re-reads the pause and decides again —
 * refused when it is closed, tried again over the new deadline otherwise. `timeout-changed` is told
 * only for a write that won, and `previousExpiresAt` is the deadline that write replaced (#1099).
 */
export const setPauseTimeoutOf =
  (parts: TimeoutParts): AnyTenantApp["setPauseTimeout"] =>
  async (given, call: PauseCallerOptions = {}) => {
    parts.accepting();
    const tenantId = call.tenantId ?? DEFAULT_TENANT_ID;
    checkedCallers("PauseCallerOptions", { ...call, tenantId });
    const override = anyAssigneeOf("PauseCallerOptions", call);
    const request = checked(given);
    let pause = await pauseOf(parts.pauses, request, tenantId);
    await assertNotHeld(parts.leases, { tenantId, rootExecutionId: pause.rootExecutionId });
    const actor = await actorOf(parts, pause, call);
    // what the hook already said yes to: asked again only when the pause is no longer that
    const permitted: { seen?: PauseSeen } = {};
    for (let attempt = 1; attempt <= MAX_TIMEOUT_ATTEMPTS; attempt += 1) {
      const asked = { pause, request, tenantId, actor, permitted, ...override };
      const changed = await changedOnce(parts, asked);
      if (changed !== undefined) return changed;
      // lost the compare-and-set: the expiry, an answer, a cancel or another change won — read what it left
      pause = await pauseOf(parts.pauses, request, tenantId);
    }
    throw new PauseError.UpdateContended({
      pauseKey: pauseKeyOf(tenantId, request.pauseId),
      attempts: MAX_TIMEOUT_ATTEMPTS,
    });
  };

/**
 * The pause's own limits (stored on its record) the change to `expiresAt` (absent: no deadline) must
 * keep, or the error that refuses it: the count of changes, the total wait counted from the first asking, and the deadline
 * of the run or quorum the pause was made under. A ceiling already behind `now` refuses every
 * deadline, as it is below any that is after `now`.
 */
function assertWithinLimits(pause: PauseRecord, expiresAt: Date | undefined): void {
  // the record's own limits: a deploy since the pause was opened changes none of them (#1307, Q-D)
  const limits = limitsOf(pause);
  if (isReached(timeoutChangesOf(pause), limits.maxExtensions))
    throw limitExceeded(pause, "maxExtensions");
  const cap = limits.maxExpiresAt;
  if (cap !== undefined && (expiresAt === undefined || isBefore(cap, expiresAt)))
    throw limitExceeded(pause, "maxTotalTimeout");
  const { boundAt } = pause;
  if (boundAt !== undefined && (expiresAt === undefined || isBefore(boundAt, expiresAt)))
    throw limitExceeded(pause, "run or quorum deadline");
}

/** The deadline a timeout change sets and the reminder before it (each absent: none), within the pause's own limits. */
async function deadlineAfter(
  parts: TimeoutParts,
  pause: PauseRecord,
  target: PauseTarget,
  timeout: SetPauseTimeoutRequest["timeout"],
): Promise<{ expiresAt?: Date; remindAt?: Date }> {
  const now = parts.clock.now();
  const { add, remind } = calendarOfTarget(parts, pause, target, assignmentOf(pause));
  const span = timeout === Timeout.None ? undefined : checkedTimeout(target, timeout);
  const expiresAt = span === undefined ? undefined : await instantAfter(span, now, add);
  assertWithinLimits(pause, expiresAt);
  assertDeadlineNotGuarded(parts.deps, pause, expiresAt);
  const remindAt = await reminderOf(
    now,
    { expiresAt, expiresIn: span },
    target.remindBefore,
    add,
    remind,
  );
  return definedFields({ expiresAt, remindAt });
}

/** The pause's target once it is permitted (a retry over the pause as the hook saw it is not asked again). */
async function permittedTarget(
  parts: TimeoutParts,
  call: {
    readonly pause: PauseRecord;
    readonly request: SetPauseTimeoutRequest;
    readonly actor: PauseActor | undefined;
    readonly anyAssignee?: true | undefined;
    readonly permitted: { seen?: PauseSeen };
  },
): Promise<PauseTarget> {
  const { pause, request, actor, permitted } = call;
  const known = targetOf(parts.deps, pause);
  if (known !== undefined) assertNotInFirstSend(pause, known);
  // a hook may have effects: a retry over the pause as it last saw it needs no second answer
  if (!isSeenAs(pause, permitted.seen)) {
    await assertTimeoutChangePermitted(parts.deps, pause, {
      actor,
      anyAssignee: call.anyAssignee,
      timeout: request.timeout,
      reason: request.reason,
    });
    permitted.seen = seenOf(pause);
  }
  return targetOfPause(parts.deps, pause);
}

/** A calendar slower than the timeout: no other writer is to blame, and asking again would not help. */
function assertAhead(pause: PauseRecord, expiresAt: Date | undefined, at: Date): void {
  // no deadline is never due: a change that takes the deadline away has nothing the calendar could be late for
  if (!isDeadlineDue(expiresAt, at)) return;
  throw new PauseError.WorkingCalendar({
    message: `pause ${pauseKeyOf(pause.tenantId, pause.pauseId)}: the deadline passed while the calendar was asked; use a longer timeout`,
  });
}

/** One try of a change over the pause as it was read; `undefined`: the compare-and-set was lost. */
async function changedOnce(
  parts: TimeoutParts,
  call: {
    readonly pause: PauseRecord;
    readonly request: SetPauseTimeoutRequest;
    readonly tenantId: string;
    readonly actor: PauseActor | undefined;
    readonly anyAssignee?: true | undefined;
    readonly permitted: { seen?: PauseSeen };
  },
): Promise<PauseTimeoutChangeResult | undefined> {
  const { pause, request, tenantId, actor } = call;
  const { timeout } = request;
  await assertOpen(parts, pause);
  const target = await permittedTarget(parts, call);
  const { expiresAt, remindAt } = await deadlineAfter(parts, pause, target, timeout);
  const reason = await maskedReason(parts.deps, pause, request.reason);
  // the calendar took time: whether the pause is still open is decided at this instant, not at
  // the call's start (#1148); the deadline itself keeps counting from `now`
  const at = parts.clock.now();
  await assertOpen(parts, pause);
  assertAhead(pause, expiresAt, at);
  const changed = await parts.pauses.changeTimeoutByTenantIdAndPauseId(
    tenantId,
    pause.pauseId,
    {
      seen: seenOf(pause),
      ...definedFields({
        expiresAt,
        previousExpiresAt: pause.expiresAt,
        remindAt,
        actor,
        reason,
      }),
    },
    at,
    recipientsIn(parts.deps.pause, pause),
  );
  if (changed === undefined) return undefined;
  noticesWritten(parts.deps.pause);
  pauseTallyOf(parts.deps.pause)?.timeoutChanged(changed);
  await toldTimeoutChanged(parts.deps, pause, {
    previousExpiresAt: pause.expiresAt,
    expiresAt,
  });
  return {
    ...(expiresAt === undefined ? {} : { expiresAt: copyOf(expiresAt) }),
    ...(pause.expiresAt === undefined ? {} : { previousExpiresAt: copyOf(pause.expiresAt) }),
  };
}
