import { randomUUID } from "node:crypto";
import { scopeKeyOf } from "../app/lease-lost.js";
import type { ChannelSender } from "../channels/channel-sender.js";
import type { HoldEscalationNoticeDto, HoldEscalationStage } from "../channels/hold-targets.js";
import type { UnknownEffect } from "../flow/runtime/compensation/unknown-effects.js";
import {
  unknownEffectsText,
  type OnHoldLift,
} from "../flow/runtime/compensation/unknown-effects-text.js";
import type { EffectKey } from "../infrastructure/effect-key.js";
import type { HeldTree } from "../infrastructure/execution-hold.js";
import { issuedKey } from "../infrastructure/issued-keys.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import {
  OutboundCallStatus,
  type OutboundCallRepository,
} from "../infrastructure/outbound-call.repository.js";
import type { Turn } from "../turns/index.js";
import { days } from "../units/index.js";
import { holdRemedyOf } from "./hold-remedies.js";

/**
 * The hold policy's notices, one per hold and stage across the cluster (#1552): before a notice goes out its intent is
 * recorded through `OutboundCallRepository` under the held tree's own lease, keyed by `(tenantId, rootExecutionId,
 * holdEpoch, stage)` — the store's fenced `saveIfAbsent` lets exactly one instance claim it, so two pods never page
 * twice. A send that failed, or whose sender died (its attempt's lease is gone: this instance holds the tree's lease
 * now), is claimed again by a compare-and-set (`markPending`) — at most `MAX_NOTICE_ATTEMPTS` times. Without a channel
 * the claim still happens and the notice is the structured log `hold.escalation-due`, once. No store schema changes:
 * the rows are outbound calls of the tree, erased and swept with it.
 */

/** The effect name of every hold notice. */
const NOTICE_NAME = "hold-notice";
/** How many times one notice is tried before it is left to the log and the operator. */
export const MAX_NOTICE_ATTEMPTS = 5;
/** How long a notice's row is kept once it ended (the outbound-call sweep removes it then). */
const NOTICE_KEPT = days(30);

/** The held tree's lease while a notice is claimed and sent: its token fences the store's writes. */
export interface NoticeLease {
  readonly token: number;
  release(): Promise<void>;
}

/** What the notices are written through. */
export interface NoticeSources {
  readonly outboundCalls: OutboundCallRepository;
  readonly log: FrameworkLog;
  /** Now, on the clock the hold's `heldAt` was taken on. */
  readonly now: () => Date;
  /** The tree's lease when it is free now; `undefined` while another holds it (the notice waits for a later tick). */
  readonly takeLease: (tree: HeldTree) => Promise<NoticeLease | undefined>;
  /** Whether the tree is still held under the same hold (its epoch), read under its lease: a lifted or ended tree is told nothing. */
  readonly isStillHeld: (tree: HeldTree) => Promise<boolean>;
  /** The effects a tree is held for because their outcome is unknown (#1850): the notice names them. */
  readonly effectsOf: (tree: HeldTree) => Promise<readonly UnknownEffect[]>;
  /** What a lift of the tree does (`HeldExecution.onLift`). */
  readonly onLiftOf: (tree: HeldTree) => Promise<OnHoldLift>;
}

/** One notice to send. */
export interface HoldNotice {
  readonly tree: HeldTree;
  readonly record?: Turn | undefined;
  readonly stage: HoldEscalationStage;
  /** The channel it goes to; absent: the log alone tells. */
  readonly channel?: ChannelSender | undefined;
  readonly assignees: readonly string[];
}

/** How a notice went. */
export enum NoticeOutcome {
  /** Its channel was told now. */
  Sent = "sent",
  /** No channel: the log told it now. */
  Logged = "logged",
  /** Another instance (or an earlier tick) told it, or gave up on it: nothing is left to do for it. */
  Already = "already",
  /** The tree is no longer held under this hold (lifted, ended, held again): nothing is told. */
  Gone = "gone",
  /** The tree's lease, or the notice itself, is another's now: a later tick tries again. */
  Busy = "busy",
  /** Its channel failed: a later tick tries again, up to `MAX_NOTICE_ATTEMPTS`. */
  Failed = "failed",
}

/** The notice's idempotency key: the same on every instance for one hold and stage. */
export const noticeKeyOf = (tree: HeldTree, stage: HoldEscalationStage): string =>
  `hold-notice:${tree.rootExecutionId}:epoch-${String(tree.hold.holdEpoch)}:${stage}`;

/**
 * The fenced key of the notice under the tree's lease at `token`. It belongs to the tree's end, as an undo does: a tree held
 * in its cancel (#1763, #1850) has its cancel mark already, which refuses every other new call.
 */
const effectKeyOf = (tree: HeldTree, stage: HoldEscalationStage, token: number): EffectKey =>
  issuedKey({
    scopeKey: scopeKeyOf(tree.tenantId, tree.rootExecutionId),
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token,
    idempotencyKey: noticeKeyOf(tree, stage),
    name: NOTICE_NAME,
    expiresAt: null,
    isCompensation: true,
  }) as EffectKey;

/** What a notice says: ids, the reason, the advice; never a value of the run. */
export function noticeInputOf(
  notice: HoldNotice,
  now: Date,
  effects: readonly UnknownEffect[] = [],
  onLift: OnHoldLift = "continues",
): HoldEscalationNoticeDto {
  const { tree, record, stage } = notice;
  const { hold } = tree;
  const remedy = holdRemedyOf(hold.reason);
  return {
    executionId: tree.rootExecutionId,
    threadId: record?.threadId ?? "",
    tenantId: tree.tenantId,
    workflow: record?.workflow ?? "",
    reason: hold.reason,
    heldByBuildId: hold.heldByBuildId ?? "",
    heldAt: new Date(hold.heldAt).toISOString(),
    holdAge: Math.max(0, now.getTime() - hold.heldAt),
    holdEpoch: hold.holdEpoch,
    stage,
    recommendedAction: effects.length === 0 ? remedy.action : unknownEffectsText(effects, onLift),
    recommendedCommand: `${remedy.command} --tenant ${tree.tenantId} --execution ${tree.rootExecutionId}`,
    assignees: [...notice.assignees],
  };
}

/**
 * The attempt this instance owns now: a new intent, or a dead or failed one claimed again; else why it is not to send: told or given up
 * (`Already`), or taken by another in this moment (`Busy`), which a later look asks about again.
 */
async function claimedAttempt(
  sources: NoticeSources,
  key: EffectKey,
  notice: HoldNotice,
  input: HoldEscalationNoticeDto,
): Promise<{ readonly owner: string } | NoticeOutcome.Already | NoticeOutcome.Busy> {
  const owner = randomUUID();
  const intent = {
    rootExecutionId: notice.tree.rootExecutionId,
    executionId: notice.tree.rootExecutionId,
    workflow: notice.record?.workflow ?? "",
    target: "hold-escalation",
    operation: notice.stage,
    idempotencyKey: key.idempotencyKey,
    request: JSON.stringify(input),
    attempt: 1,
    attemptOwner: owner,
    step: { nodeId: "hold-policy", visitNumber: notice.tree.hold.holdEpoch },
  };
  if (await sources.outboundCalls.saveIfAbsent(key, intent)) return { owner };
  const found = await sources.outboundCalls.findByKey(key);
  if (found === undefined) return NoticeOutcome.Busy;
  if (isSettled(found)) return NoticeOutcome.Already;
  if (!isRetried(found, key.token)) return NoticeOutcome.Busy;
  const expected = {
    status: found.status,
    attempt: found.attempt,
    attemptOwner: found.attemptOwner,
  };
  const claim = { attempt: found.attempt + 1, attemptOwner: owner };
  return (await sources.outboundCalls.markPending(key, expected, claim))
    ? { owner }
    : NoticeOutcome.Busy;
}

/** Whether nothing is left to do for a recorded notice: it was told, or it has no attempts left. */
const isSettled = ({ status, attempt }: OutboundCallRecord): boolean =>
  attempt >= MAX_NOTICE_ATTEMPTS || status === OutboundCallStatus.Completed;

/**
 * Whether a recorded notice is tried again: it failed, or its sender's lease is gone (it was written at an older token
 * than the one this instance holds).
 */
const isRetried = ({ status, token: writtenAt }: OutboundCallRecord, token: number): boolean =>
  status === OutboundCallStatus.Failed ||
  (status === OutboundCallStatus.Pending && writtenAt < token);

/** Tells the notice: its channel, else the log. */
async function delivered(
  sources: NoticeSources,
  notice: HoldNotice,
  key: EffectKey,
  input: HoldEscalationNoticeDto,
): Promise<NoticeOutcome> {
  const subject = { executionId: notice.tree.rootExecutionId, tenantId: notice.tree.tenantId };
  if (notice.channel === undefined) {
    sources.log.warn(
      "hold.escalation-due",
      `execution ${input.executionId} is held (${input.reason}, ${input.stage} notice, held ${String(input.holdAge)} ms) and no escalation channel is wired: ${input.recommendedAction} — ${input.recommendedCommand}`,
      subject,
    );
    return NoticeOutcome.Logged;
  }
  await notice.channel.send({
    pauseId: key.idempotencyKey,
    input,
    assignees: notice.assignees,
    trail: [],
  });
  return NoticeOutcome.Sent;
}

/** Sends one notice once across the cluster (see the module's comment). */
export async function sentNotice(
  sources: NoticeSources,
  notice: HoldNotice,
): Promise<NoticeOutcome> {
  const lease = await sources.takeLease(notice.tree);
  if (lease === undefined) return NoticeOutcome.Busy;
  try {
    if (!(await sources.isStillHeld(notice.tree))) return NoticeOutcome.Gone;
    const key = effectKeyOf(notice.tree, notice.stage, lease.token);
    const effects = await sources.effectsOf(notice.tree);
    // said only beside the effects of unknown outcome: any other hold goes on from where it stopped
    // Stryker disable next-line StringLiteral: equivalent: noticeInputOf ignores onLift when effects.length === 0
    const onLift = effects.length === 0 ? "continues" : await sources.onLiftOf(notice.tree);
    const input = noticeInputOf(notice, sources.now(), effects, onLift);
    const claimed = await claimedAttempt(sources, key, notice, input);
    if (typeof claimed === "string") return claimed;
    const { owner } = claimed;
    const keptUntil = new Date(sources.now().getTime() + NOTICE_KEPT);
    try {
      const outcome = await delivered(sources, notice, key, input);
      await sources.outboundCalls.markCompleted(key, owner, JSON.stringify({ outcome }), keptUntil);
      return outcome;
    } catch (error) {
      const failure = {
        name: "HoldNoticeFailed",
        code: "hold.notice-failed",
        message: String(error),
      };
      await sources.outboundCalls.markFailed(key, owner, failure, keptUntil);
      sources.log.warn(
        "hold.notice-failed",
        `the ${notice.stage} notice of held execution ${notice.tree.rootExecutionId} failed; a later tick tries again`,
        { executionId: notice.tree.rootExecutionId, tenantId: notice.tree.tenantId },
      );
      return NoticeOutcome.Failed;
    }
  } finally {
    await lease.release();
  }
}
