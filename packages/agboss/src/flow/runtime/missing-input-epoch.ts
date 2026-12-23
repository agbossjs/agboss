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
export type AskEpochSeam = Pick<PauseSeam, "pauses" | "history" | "trees">;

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

/** The tree key an ask keeps the thread's newest operator lift under, as it was when the ask opened (#1571). */
const liftSeqKeyOf = (stepKey: string): string => `@agboss/ask-lift-seq/${stepKey}`;

const treeOf = (frame: FrameSpec) => ({
  tenantId: frame.execution.tenant.tenantId,
  rootExecutionId: rootFactsOf(frame.execution).executionId,
});

/** What the thread's status history says: the `seq` of its newest operator lift (never the hold policy's own), of its newest hold and of its newest row, 0 for none. */
async function newestSeqsOf(
  ask: AskEpochSeam,
  frame: FrameSpec,
): Promise<{
  readonly lift: number;
  readonly hold: number;
  readonly tip: number;
  readonly liftAt: number;
}> {
  const history = await ask.history?.statusHistory(
    frame.execution.tenant.tenantId,
    rootFactsOf(frame.execution).threadId,
  );
  let seqs = { lift: 0, hold: 0, tip: 0, liftAt: Number.NEGATIVE_INFINITY };
  for (const row of history ?? []) {
    seqs = { ...seqs, tip: Math.max(seqs.tip, row.seq) };
    if (row.trigger === StatusTrigger.Hold) seqs = { ...seqs, hold: Math.max(seqs.hold, row.seq) };
    if (row.trigger === StatusTrigger.LiftHold && row.actor !== HOLD_POLICY_ACTOR)
      seqs = {
        ...seqs,
        lift: Math.max(seqs.lift, row.seq),
        liftAt: Math.max(seqs.liftAt, row.at.getTime()),
      };
  }
  return seqs;
}

/**
 * The ask under `stepKey` is about to open: the thread's newest operator lift is kept with the tree, once, so a lift is later
 * told as after the ask by the history's own order — two instances' clocks never say it.
 */
export async function noteAskOpened(
  frame: FrameSpec,
  ask: AskEpochSeam,
  stepKey: string,
): Promise<void> {
  if (ask.trees === undefined || ask.history === undefined) return;
  const { lift } = await newestSeqsOf(ask, frame);
  await ask.trees.saveIfAbsentInTree(treeOf(frame), liftSeqKeyOf(stepKey), lift);
}

/**
 * Whether an operator lifted the tree after `pause` (the ask under `stepKey`) closed: its ask is spent, the next epoch asks
 * again. By the history's `seq` — a lift newer than the one the ask opened with and than the newest hold, which the ask's own
 * expiry raised; an ask opened before its lift was kept (`noteAskOpened`), or a history pruned whole since, is told by the lift's time and the pause's.
 */
async function isLiftedAfter(
  ask: AskEpochSeam,
  frame: FrameSpec,
  stepKey: string,
  pause: PauseRecord,
): Promise<boolean> {
  const opened = await ask.trees?.findByIdInTree(treeOf(frame), liftSeqKeyOf(stepKey));
  const seqs = await newestSeqsOf(ask, frame);
  // a history whose newest row is below the kept lift was pruned whole: its seq began again, so it is told by the times
  if (typeof opened === "number" && seqs.tip >= opened)
    return seqs.lift > opened && seqs.lift > seqs.hold;
  return pause.resolvedAt !== undefined && seqs.liftAt > pause.resolvedAt.getTime();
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
  return (await isLiftedAfter(ask, frame, newest.record.stepKey, tailOf(newest.record)))
    ? next
    : newest.record.stepKey;
}
