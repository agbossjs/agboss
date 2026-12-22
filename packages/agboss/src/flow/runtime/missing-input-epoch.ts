import { HOLD_POLICY_ACTOR } from "../../application/hold-policy.js";
import { PauseStatus, type PauseRecord } from "../../infrastructure/pause-record.js";
import type { PauseSeam } from "../../pause/index.js";
import { livePauseOf } from "../../run/waiting-pauses.js";
import { StatusTrigger } from "../../turns/index.js";
import { rootFactsOf, type FrameSpec } from "../context/frame.js";

/**
 * The ask's epoch (#1571, the answers to Q1): which step key the ask for a visit's missing inputs is under —
 * `<step key>:missing-input`, then `…@1`, `…@2`. It is read from the ask's own pause records, never pruned while the
 * tree lives, and only the newest lift of the thread's history: never from a count a retention could lower. An ask of
 * this question that waits or was answered keeps its key. The newest ask that closed unanswered keeps its key too —
 * the tree is held again — until an operator lifts the tree after it closed: then the next key, a new pause (a new id:
 * its channel is told again). A build that asks other fields than the newest ask's opens the next key at once. The
 * epoch is in the ask's key only, never in the step's own.
 */

/** What the epoch is read from: the pause records and the threads' history. */
export type AskEpochSeam = Pick<PauseSeam, "pauses" | "history">;

/** What the ask asks: its identity, the part of its input a re-entry compares. */
export interface AskIdentity {
  readonly workflow: string;
  readonly node: string;
  readonly fields: readonly string[];
}

/** The step key every ask of the visit is under: its first, and `@<n>` after it for each new epoch. */
const askKeyOf = (frame: FrameSpec): string => `${frame.step.idempotencyKey}:missing-input`;

/** The epoch of an ask's key: 0 for the first, `n` for `…@n`; `undefined` for a key of no ask of this visit. */
function epochOf(stepKey: string, base: string): number | undefined {
  if (stepKey === base) return 0;
  if (!stepKey.startsWith(`${base}@`)) return undefined;
  const epoch = Number(stepKey.slice(base.length + 1));
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : undefined;
}

/** Whether a pause of the ask closed for good without an answer: expired, withdrawn, ended with its tree. */
const isClosedUnanswered = (pause: PauseRecord): boolean =>
  pause.status === PauseStatus.Cancelled
    ? pause.reassignedTo === undefined
    : pause.status !== PauseStatus.Pending && pause.answer === undefined;

/** Whether a pause asks this question: the same workflow, node and missing fields. */
const isSameAsk = (pause: PauseRecord, identity: AskIdentity): boolean =>
  pause.input.workflow === identity.workflow &&
  pause.input.node === identity.node &&
  JSON.stringify(pause.input.fields) === JSON.stringify(identity.fields);

/**
 * When an operator last lifted a hold of the tree, in ms — `app.liftHold`, `agboss holds lift`, the control API; never
 * the hold policy's own lift; `-Infinity` when none did. Only the newest row is read: a retention that prunes the
 * history keeps it.
 */
async function lastLiftOf(ask: AskEpochSeam, tenantId: string, threadId: string): Promise<number> {
  const history = await ask.history?.statusHistory(tenantId, threadId);
  const lifts = history?.filter(
    (row) => row.trigger === StatusTrigger.LiftHold && row.actor !== HOLD_POLICY_ACTOR,
  );
  return (
    lifts?.reduce((last, row) => Math.max(last, row.at.getTime()), Number.NEGATIVE_INFINITY) ??
    Number.NEGATIVE_INFINITY
  );
}

/** Whether an operator lifted the tree after `pause` closed: its ask is spent, the next epoch asks again. */
async function isLiftedAfter(
  ask: AskEpochSeam,
  frame: FrameSpec,
  pause: PauseRecord,
): Promise<boolean> {
  const root = rootFactsOf(frame.execution);
  const lift = await lastLiftOf(ask, frame.execution.tenant.tenantId, root.threadId);
  return pause.resolvedAt !== undefined && lift > pause.resolvedAt.getTime();
}

/** The step key of the visit's ask for `identity` (see above). */
export async function askKeyFor(
  frame: FrameSpec,
  ask: AskEpochSeam,
  identity: AskIdentity,
): Promise<string> {
  const base = askKeyOf(frame);
  const root = rootFactsOf(frame.execution);
  const records = await ask.pauses.findAllByTenantIdAndRootExecutionId(
    frame.execution.tenant.tenantId,
    root.executionId,
  );
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  const tailOf = (record: PauseRecord): PauseRecord => livePauseOf(byId, record.pauseId) ?? record;
  const asks = records.flatMap((record) => {
    const epoch = epochOf(record.stepKey, base);
    return epoch === undefined ? [] : [{ record, epoch }];
  });
  const live = asks.find(
    ({ record }) => isSameAsk(record, identity) && !isClosedUnanswered(tailOf(record)),
  );
  if (live !== undefined) return live.record.stepKey;
  const newest = asks.reduce<(typeof asks)[number] | undefined>(
    (found, one) => (found === undefined || one.epoch > found.epoch ? one : found),
    undefined,
  );
  if (newest === undefined) return base;
  const next = `${base}@${String(newest.epoch + 1)}`;
  // another question (a build that asks other fields): a fresh ask at once, never a refused re-entry
  if (!isSameAsk(newest.record, identity)) return next;
  return (await isLiftedAfter(ask, frame, tailOf(newest.record))) ? next : newest.record.stepKey;
}
