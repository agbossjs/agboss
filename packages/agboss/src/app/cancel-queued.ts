import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../infrastructure/root-execution-queue.repository.js";
import { isUnclaimedRoot } from "../infrastructure/root-queue-results.js";
import { isLiveRow } from "../infrastructure/tenant-fairness.js";
import type { Turn } from "../turns/index.js";
import type { CancelCommand } from "./cancel-paused.js";
import {
  endedLeftover,
  endedRecord,
  endOfStatus,
  recordBeforeWithdrawal,
} from "./cancel-queued-record.js";
import { writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import { assertUndoReadable } from "./ended-tree.js";
import type { ThreadAccess } from "../run/thread.js";

/**
 * `app.cancel` and `app.stop` of the roots that wait in the durable queue (#1614, ADR-0045). A root nobody claimed has run no
 * step, so there is nothing to undo: its row is withdrawn — atomically, a claim and a withdrawal of one row never both win —
 * and its `queued` record ends `cancelled` (`stopped`). A root a worker claimed and did not begin keeps the way a running
 * tree has: the request is written on its tree (the lease row's mark, then the tree key) and the worker, which reads it
 * before its first step, ends the root. An `Ingress` instance does all of this without ever holding a lease.
 */

/** What `app.cancel` and `app.stop` need of the queue besides the tree's marks. */
export interface QueuedInterruptParts extends CancelParts {
  readonly rootQueue: RootExecutionQueueRepository;
}

/** What became of a thread's queued roots: how many were withdrawn here, and how many a worker was left to end. */
export interface QueuedSettlement {
  readonly withdrawn: number;
  readonly requested: number;
}

/** A record's status is text: it may be compared with these. */
const QUEUED: string = ExecutionRecordStatus.Queued;
const RUNNING: string = ExecutionRecordStatus.Running;

/** How many of a thread's last records are looked at for its queued roots. */
const RECORDS = 20;

/** The root a request is written for, as its row names it. */
interface AskedRoot {
  readonly tenantId: string;
  readonly executionId: string;
  readonly threadId: string;
}

/** Whether a root whose record is not there may still run: its row waits or is claimed (an erased tree has neither). */
async function hasOpenRow(parts: QueuedInterruptParts, root: AskedRoot): Promise<boolean> {
  const row = await parts.rootQueue.findByTenantIdAndExecutionId(root.tenantId, root.executionId);
  return (
    row !== undefined && (isUnclaimedRoot(row) || row.status === ExecutionRecordStatus.Running)
  );
}

/**
 * A root a worker holds: the request written on its tree for the worker to read, whether its record is written yet or not.
 * `true` when it ends by it — it is not over yet, or it ended cancelled or stopped meanwhile; `false` when it ended another way
 * between the look and the request, which then goes with the tree's keys.
 */
async function requested(
  parts: QueuedInterruptParts,
  root: AskedRoot,
  command: CancelCommand,
): Promise<boolean> {
  const { tenantId, executionId, threadId } = root;
  const tree = { tenantId, rootExecutionId: executionId };
  await writeCancelRequest(parts, tree, {
    requestedAt: parts.clock.now().toISOString(),
    ownerId: command.ownerId ?? null,
    reason: command.reason,
    threadId,
    kind: command.kind,
    mode: command.mode,
  });
  const record = await parts.deps.turns.findByTenantIdAndRunId(tenantId, executionId);
  const end = record === undefined ? undefined : endOfStatus(record.status);
  if (end === "live" || (end === undefined && (await hasOpenRow(parts, root)))) return true;
  await parts.trees.deleteAllInTree(tree);
  return end === "ended";
}

/** What became of one root of the thread. */
type Settled = "ended" | "asked" | "none";

/** A root whose row this call withdrew: its record ended, or — a stalled claimer moved it first — the claimer asked to end it. */
async function settledWithdrawn(
  parts: QueuedInterruptParts,
  row: QueuedRootExecution,
  command: CancelCommand,
): Promise<Settled> {
  const end = await endedRecord(parts.deps, row, command);
  if (end === "live") return (await requested(parts, row, command)) ? "asked" : "none";
  return end === "ended" ? "ended" : "none";
}

/**
 * A row that reads `Queued` or parked (#1890), withdrawn — atomically against a claim; `false` when it is not queued or a claim won. Its record is
 * there first (`recordBeforeWithdrawal`), so an accepted root is never gone without a trace: a call that cannot write the record
 * withdraws nothing, one that fails past the withdrawal leaves a record a repeated call ends.
 */
async function isWithdrawn(
  { deps, rootQueue }: QueuedInterruptParts,
  row: QueuedRootExecution,
): Promise<boolean> {
  if (!isUnclaimedRoot(row)) return false;
  if (isLiveRow(row)) await recordBeforeWithdrawal(deps, row);
  return rootQueue.withdrawQueuedByExecutionId(row.tenantId, row.executionId);
}

/**
 * One root whose row waits in the queue, withdrawn and its record ended cancelled (an erasure's phase 1, #1614): nothing ran, so
 * nothing is undone and no worker is needed. `false` when a worker claimed it first (the mark the caller wrote is what the worker
 * ends it by) or the root is over. A record still `queued` whose row is gone or ended — another withdrew the row and died before
 * the record (#1609) — is ended here: no sweep looks at it, and an erasure would wait for it for ever.
 */
export async function withdrawnRoot(
  parts: QueuedInterruptParts,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  command: CancelCommand,
): Promise<boolean> {
  const row = await parts.rootQueue.findByTenantIdAndExecutionId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  if (row?.status === ExecutionRecordStatus.Running) return false;
  if (row === undefined || !isUnclaimedRoot(row)) return endedLeftover(parts.deps, tree, command);
  if (!(await isWithdrawn(parts, row))) return false;
  // a shadow (#1665) has no record of its own to end
  if (!isLiveRow(row)) return true;
  // moved by a stalled claimer first: it is that worker's to end, by the mark the caller wrote
  return (await endedRecord(parts.deps, row, command)) === "ended";
}

/**
 * One root of the thread whose row is open after the withdrawal: withdrawn now when it reads `Queued` (queued since the first
 * look, or claimed during the withdrawal and put back since), else — claimed, again when the withdrawal just now lost to a
 * claim — asked to end: the worker reads the request after whichever claim takes it. A root whose record rests or is over is not
 * the queue's to end. A `running` one's checkpoint must be readable for its undo first, as for any cancel.
 */
async function settledRow(
  parts: QueuedInterruptParts,
  row: QueuedRootExecution,
  command: CancelCommand,
): Promise<Settled> {
  const { deps } = parts;
  if (await isWithdrawn(parts, row)) return settledWithdrawn(parts, row, command);
  const { tenantId, executionId, threadId } = row;
  const record = await deps.turns.findByTenantIdAndRunId(tenantId, executionId);
  if (record?.status === RUNNING) {
    // Stryker disable next-line LogicalOperator: equivalent: assertUndoReadable never reads state.startedVersion
    const startedVersion = record.configVersion ?? deps.config.version;
    const state = { runId: executionId, threadId, tenantId, startedVersion };
    await assertUndoReadable(parts, state, command);
  } else if (record !== undefined && record.status !== QUEUED)
    // Stryker disable next-line StringLiteral: callers only count "ended" and "asked"
    return "none";
  return (await requested(parts, row, command)) ? "asked" : "none";
}

/**
 * One `queued` record whose row was not among the thread's open ones: queued since that look, it is settled by its row; else
 * the row ended or was erased under it, and it is ended here.
 */
async function settledRecord(
  parts: QueuedInterruptParts,
  record: Turn & { readonly runId: string },
  command: CancelCommand,
): Promise<Settled> {
  const { tenantId, runId } = record;
  const row = await parts.rootQueue.findByTenantIdAndExecutionId(tenantId, runId);
  if (row !== undefined && (row.status === ExecutionRecordStatus.Running || isUnclaimedRoot(row)))
    return settledRow(parts, row, command);
  const tree = { tenantId, rootExecutionId: runId };
  return (await endedLeftover(parts.deps, tree, command)) ? "ended" : "none";
}

/**
 * The thread's queued roots, cancelled or stopped (`command.kind`): each row withdrawn by its id, its record written first, and
 * the record ended — only a row that was looked at, so one queued meanwhile is the second look's; a root whose row a
 * worker claimed gets the request, found by its row — its record may not be written yet (#1609); a `queued` record with no row
 * left (a row ended or erased under it) is ended here, so no record waits for ever. A root is counted only when it is ended or
 * was asked to: one that ran to its end first is neither.
 */
export async function interruptedQueued(
  parts: QueuedInterruptParts,
  thread: ThreadAccess,
  command: CancelCommand,
): Promise<QueuedSettlement> {
  const { deps, rootQueue } = parts;
  const { tenantId, threadId, ownerId, anyOwner } = thread;
  // the caller's own roots, by the store's statement: another owner's or workflow's row on the same id is not this call's
  const roots = { tenantId, threadId, workflow: deps.config.name, ownerId, anyOwner };
  // the shadows of its roots (#1665) go with them while they wait: they have no record, and are no execution of the caller's
  const openRows = async (): Promise<readonly QueuedRootExecution[]> => {
    const open = await rootQueue.findOpenByThread(roots);
    for (const shadow of open.filter((row) => !isLiveRow(row))) await isWithdrawn(parts, shadow);
    return open.filter(isLiveRow);
  };
  // Stryker disable next-line ArrayDeclaration: equivalent: a stand-in string is never counted by count("ended") or count("asked")
  const settled: Settled[] = [];
  const seen = new Set<string>();
  for (const row of await openRows())
    if (await isWithdrawn(parts, row)) {
      seen.add(row.executionId);
      settled.push(await settledWithdrawn(parts, row, command));
    }
  for (const row of await openRows()) {
    if (seen.has(row.executionId)) continue;
    seen.add(row.executionId);
    settled.push(await settledRow(parts, row, command));
  }
  const waiting = (await deps.turns.lastTurns(tenantId, threadId, RECORDS)).filter(
    (record): record is Turn & { readonly runId: string } =>
      record.status === QUEUED &&
      record.workflow === deps.config.name &&
      record.runId !== null &&
      !seen.has(record.runId),
  );
  for (const record of waiting) settled.push(await settledRecord(parts, record, command));
  const count = (kind: Settled): number => settled.filter((one) => one === kind).length;
  return { withdrawn: count("ended"), requested: count("asked") };
}
