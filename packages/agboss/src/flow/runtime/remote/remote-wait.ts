import { livePausesOf } from "../../../run/waiting-pauses.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { interrupt } from "../../../langchain-adapter/graph.js";
import { ExecutionRecordStatus } from "../../../infrastructure/execution-record.repository.js";
import type { QueuedChildExecution } from "../../../infrastructure/child-execution-queue.repository.js";
import { treeKeyOf } from "../../../infrastructure/in-memory-database.js";
import { PauseStatus } from "../../../infrastructure/pause-record.js";
import { isForOwnSnapshot } from "../../../resume/child-entries.js";
import { seconds, type Milliseconds } from "../../../units/index.js";
import type { ExecutionGraph } from "../build.js";
import { answersThread, resumeMapOf } from "../answered-interrupts.js";
import type { ChildWaiting } from "../child-own-thread.js";
import { assertNotResting, isWithdrawn, lostToClaim, savedChild } from "./remote-claim.js";
import type { RemoteChildSite } from "./remote-child.js";
import { lastStateOf } from "./remote-state.js";
import { checkStoppedWaiting } from "./remote-child-parked.js";
import { ChildOffers } from "./child-tree.js";
import { remoteChildSignals } from "./remote-child-signals.js";

/**
 * A parent's wait for its child on another instance, and the answers it hands down to it. A worker whose build cannot use an answer
 * takes nothing and rests the child again (#1614): the child is then queued once more, for a build of the parent's own snapshot only,
 * whose form takes the answer (the holder checked it) — so the worker that cannot use it does not claim the child again and again.
 */

/** How often a waiting parent reads its child's row (another process gives no hint). */
const RECHECK_EVERY: Milliseconds = seconds(1);
/** How long a parent waits for a claim of a child kept for its own snapshot: one sweep of a worker (`SWEEP_EVERY`, whose file loads this one). */
const KEPT_FOR: Milliseconds = seconds(30);

const isSettled = (row: QueuedChildExecution): boolean =>
  row.status === ExecutionRecordStatus.Answered ||
  row.status === ExecutionRecordStatus.Failed ||
  row.status === ExecutionRecordStatus.Paused;

class RemoteChildLostError extends Error {
  override name = "RemoteChildLostError";
}

/**
 * Whether nobody claimed a child kept for a build of its own snapshot (#1614) for `KEPT_FOR`: its parent waits for it no longer, and
 * the tree rests. The row stays queued, so a worker of that build which starts later claims it all the same.
 */
const isKeptWaiting = (site: RemoteChildSite, row: QueuedChildExecution): boolean =>
  row.status === ExecutionRecordStatus.Queued &&
  isForOwnSnapshot(row) &&
  site.children.clock.now().getTime() - row.queuedAt.getTime() >= KEPT_FOR;

/** Whether the parent's wait for the child is over: its row settled, or nobody came for one kept for its own snapshot. */
const isOver = (site: RemoteChildSite, row: QueuedChildExecution): boolean =>
  isSettled(row) || isKeptWaiting(site, row);

/** The child's row, and whether this pass saw it before it settled — it queued it, or found it unsettled (#562). */
export interface SeenRow {
  readonly row: QueuedChildExecution;
  readonly isSeen: boolean;
}

/** The child's row: queued now unless it is there (a re-entry after a pause or a crash). */
async function queuedRow(
  site: RemoteChildSite,
): Promise<{ readonly row: QueuedChildExecution | undefined; readonly isQueuedHere: boolean }> {
  const { queue } = site.children;
  const found = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
  if (found !== undefined) return { row: found, isQueuedHere: false };
  const isQueuedHere = await savedChild(site, site.run);
  remoteChildSignals.queued();
  const row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
  return { row, isQueuedHere };
}

/** Whether the child's thread has a checkpoint: a step runs only after the one before it is saved. */
type HasBegun = () => Promise<boolean>;

/** Until the child's row settles; a `Running` row whose worker lost its lease is reclaimed (#333 PR 4). */
async function endedRow(
  site: RemoteChildSite,
  initial: QueuedChildExecution | undefined,
  hasBegun: HasBegun,
): Promise<QueuedChildExecution> {
  const { queue, clock } = site.children;
  const key = treeKeyOf(site.tenantId, site.executionId);
  const offers = new ChildOffers(site.children.tree);
  const waitedSince = clock.now();
  let row = initial;
  let childLeft = false;
  for (;;) {
    site.signal.throwIfAborted();
    if (row === undefined)
      throw new RemoteChildLostError(`child execution ${site.executionId} is no longer queued`);
    if (isOver(site, row)) return row;
    await assertNotResting(site, row);
    if (await lostToClaim(site, row, waitedSince, hasBegun)) {
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
      continue;
    }
    const watch = remoteChildSignals.watchEnd(key);
    try {
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
      if (row !== undefined && isOver(site, row)) return row;
      if (row !== undefined) await offers.look(row);
      await clock.sleep(RECHECK_EVERY, AbortSignal.any([watch.signal, site.signal]));
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
      childLeft = await checkStoppedWaiting(site, row, childLeft, watch.signal.aborted);
    } finally {
      watch.close();
    }
  }
}

/** Queues the child if absent and awaits its pass while yielding the parent's lease (#333 PR 4). */
async function waitedRow(
  site: RemoteChildSite,
  isRequeued: boolean,
  hasBegun: HasBegun,
): Promise<SeenRow> {
  const { row: initial, isQueuedHere } = await queuedRow(site);
  // settled before this pass looked, by a row it did not queue: an end it only reads (#562)
  if (initial !== undefined && isSettled(initial))
    return { row: initial, isSeen: isQueuedHere || isRequeued };
  const wait = (): Promise<QueuedChildExecution> => endedRow(site, initial, hasBegun);
  const yieldWhile = site.children.yieldWhile;
  const row = await (yieldWhile === undefined ? wait() : yieldWhile(wait));
  return { row, isSeen: true };
}

const waitingOf = (site: RemoteChildSite): ChildWaiting => ({
  waitingForChild: {
    executionId: site.executionId,
    thread: site.run.thread,
    node: site.node,
    isRecursive: site.isRecursive,
    remote: true,
  },
});

type ResumeMap = Readonly<Record<string, string>>;

/** The pauses a resume map answers, at every depth: below a waiting marker, the child's own map as JSON. */
export const pauseIdsIn = (resume: ResumeMap): readonly string[] =>
  Object.values(resume).flatMap((value) =>
    value.startsWith("{") ? pauseIdsIn(resumeMapOf(value)) : [value],
  );

/** Whether the child rested with an answer of `resume` untaken: a step marks an answer `Taken` before it acts on it. */
async function isAnswerLeft(site: RemoteChildSite, resume: ResumeMap): Promise<boolean> {
  const pauses =
    (await site.children.pauses?.findAllByTenantIdAndRootExecutionId(
      site.tenantId,
      site.rootExecutionId,
    )) ??
    // Stryker disable next-line ArrayDeclaration: equivalent: a string entry has pauseId undefined so livePausesOf drops it
    [];
  return livePausesOf(pauses, pauseIdsIn(resume)).some(
    (pause) => pause.status === PauseStatus.Resolved,
  );
}

/** Queues the resting child with its answers; `isKept`: for a build of this instance's snapshot only. */
async function requeued(
  site: RemoteChildSite,
  resume: ResumeMap,
  isKept: boolean,
): Promise<boolean> {
  const isSaved = await savedChild(site, { ...site.run, resume }, isKept);
  if (isSaved) remoteChildSignals.queued();
  return isSaved;
}

/** What a pass handed down to the child last, and whether that was for the parent's own snapshot only. */
interface HandedDown {
  readonly resume: ResumeMap;
  readonly isKept: boolean;
}

const isSameMap = (one: ResumeMap | undefined, other: ResumeMap): boolean =>
  JSON.stringify(one) === JSON.stringify(other);

/**
 * Whether a child kept queued may stay so: it waits for a build of this instance's own snapshot. One kept for another snapshot — the
 * tree is held by another build now, which can use the answer — is taken out of the queue, to be queued again for this one.
 */
async function staysKept(site: RemoteChildSite, row: QueuedChildExecution): Promise<boolean> {
  if (row.status !== ExecutionRecordStatus.Queued) return false;
  if (row.snapshotHash === site.children.build?.()?.snapshotHash) return true;
  // a parent that lost its tree takes nothing out of the queue (#1897): the child is the next holder's
  const lease = await site.children.confirmHeld?.();
  // not withdrawn: a worker of that snapshot has just claimed it
  return !(await isWithdrawn(site, lease));
}

const isResting = ({ status }: QueuedChildExecution): boolean =>
  status === ExecutionRecordStatus.Paused || status === ExecutionRecordStatus.Queued;

/** Continues the child across passes: interrupts while it rests, re-queues with `resume` on `app.resume`. */
export async function settledRow(
  graph: ExecutionGraph,
  config: RunnableConfig,
  site: RemoteChildSite,
): Promise<SeenRow> {
  const hasBegun: HasBegun = async () =>
    (await lastStateOf(graph, config, site.run.thread)) !== undefined;
  let isRequeued = false;
  let handed: HandedDown | undefined;
  for (;;) {
    const seen = await waitedRow(site, isRequeued, hasBegun);
    if (!isResting(seen.row)) return seen;
    if (handed?.isKept === false && (await isAnswerLeft(site, handed.resume))) {
      handed = { resume: handed.resume, isKept: true };
      isRequeued = await requeued(site, handed.resume, true);
      continue;
    }
    const resume = resumeMapOf(interrupt(waitingOf(site)));
    // an earlier wait's value, replayed: these answers were handed down in this pass and left
    if (isSameMap(handed?.resume, resume) || (await staysKept(site, seen.row))) continue;
    if (await answersThread(graph, config, site.run.thread, resume, site.pauses)) {
      handed = { resume, isKept: false };
      isRequeued = await requeued(site, resume, false);
    }
  }
}
