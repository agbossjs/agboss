import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import { writtenEnd } from "../run/ended-record.js";
import { failedOutcome } from "../run/execute.js";
import { RecordEnd } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import { rootRecordOf } from "./ended-tree.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { isHandedOver } from "./handed-over.js";
import type { TreeState } from "./tree-move-types.js";
import { isUnbegun, queuedAgain } from "./unbegun-root.js";
import { claimParked, type ParkedRootParts } from "./parked-roots.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";

/** What the worker does with the queue row after it ran. */
export type QueuedRootEnd =
  /** The root ended or rests: the row gets this status. `unrecorded` says why when no record is left that could. */
  | {
      readonly kind: "ended";
      readonly status: ExecutionRecordStatus;
      readonly unrecorded?: string;
    }
  /**
   * The tree's lease is another's, or the row is not to run as it is: it goes back to the queue, and this instance skips it for a short pause.
   * `onQueued` changes the row once it is back, and says whether it did: the skip is over then. Without a skip meanwhile this instance,
   * woken by the row's return, would claim it unchanged again and again.
   */
  | { readonly kind: "locked"; readonly onQueued?: () => Promise<boolean> }
  /** A store did not answer before the root began: no step ran, the row goes back to the queue (#1609). */
  | { readonly kind: "unstarted" }
  /** The payload cannot be opened here (no key, damaged): another instance may; the row goes back to the queue. */
  | { readonly kind: "unreadable" }
  /** Its variant's profile cannot be built here (#1665): the row goes back, this instance's claims pass it by, and nothing waits for it. */
  | { readonly kind: "left" };

export const FAILED: QueuedRootEnd = { kind: "ended", status: ExecutionRecordStatus.Failed };

const { Running, Paused, Queued } = ExecutionRecordStatus;
/** A record's status is text: it may be compared with this. */
const RUNNING_TEXT: string = Running;

/** The row's end for a record that another path moved: what it made of it. */
export async function endOfMoved(
  deps: AppDeps,
  state: TreeState,
): Promise<QueuedRootEnd | undefined> {
  const status = (await rootRecordOf(deps, state))?.status;
  const ended = Object.values(ExecutionRecordStatus).find((known) => known === status);
  // running or paused: another holder moves it, the recovery sweep continues it — the row is not this worker's to end
  if (ended === undefined || [Running, Paused, Queued].includes(ended)) return undefined;
  return { kind: "ended", status: ended };
}

/**
 * The end for a root whose tree is paused (#1890), under its lease: its record `queued` again, its row given up, nothing left for this
 * worker; when a store fails at either, tried again: a paused root never ends for it.
 */
export async function parkedEnd(
  { deps, cancel }: { readonly deps: AppDeps; readonly cancel: ParkedRootParts },
  state: TreeState,
  row: QueuedRootExecution,
  lease: HeldExecutionLease,
): Promise<QueuedRootEnd | undefined> {
  try {
    // another worker has the root: neither its record nor its row is this one's
    if (!(await queuedAgain(deps, state, lease))) return undefined;
  } catch {
    // whatever the store said: a paused root did not fail, its row is claimed again and finds the pause
    return { kind: "unstarted" };
  }
  return (await claimParked(cancel, row)) ? undefined : { kind: "unstarted" };
}

/** The statuses of a record that a failed start ends: a tree that rests is not failed by it. */
const STARTING: readonly string[] = [Queued, Running];

/**
 * The end of a root whose run failed before its first pass could record it, written under the tree's `lease` (#1850): a worker
 * that stalled past its lease — in a call of the application's own, say — must not fail a root that another one runs, whose
 * steps may have paid. `undefined`: another worker has the root, and its row is not this one's to end either. A record that
 * cannot be read rejects: nothing says whose the root is, and a look at its row puts it back when it never began.
 */
export async function failedStart(
  deps: AppDeps,
  state: TreeState,
  error: unknown,
  lease: HeldExecutionLease,
): Promise<QueuedRootEnd | undefined> {
  const record = await rootRecordOf(deps, state);
  if (record === undefined) return FAILED;
  if (!STARTING.includes(record.status)) return endOfMoved(deps, state);
  // what it spent before its first step stays in its record (#1609)
  const outcome = { ...failedOutcome(error, []), costUsd: record.costUsd };
  const run = { runId: state.runId, turnId: record.id };
  try {
    const end = await writtenEnd({ turns: deps.turns, lease }, run, outcome);
    if (end === RecordEnd.LeaseLost) return undefined;
    return end === RecordEnd.Written ? FAILED : await endOfMoved(deps, state);
  } catch (refusal) {
    if (isHandedOver(refusal)) return undefined;
    throw refusal;
  }
}

/**
 * The end of a root whose payload no worker can run, found under the `lease` it was opened under (#1895). Only one that never
 * began is failed (#1850): a begun one is the recovery's to go on with, its steps may have paid.
 */
export async function failedUnstartable(
  deps: AppDeps,
  state: TreeState,
  error: unknown,
  lease: HeldExecutionLease,
): Promise<QueuedRootEnd | undefined> {
  const status = (await rootRecordOf(deps, state))?.status;
  const isRunning = status === RUNNING_TEXT;
  return isRunning && !(await isUnbegun(deps, state))
    ? undefined
    : failedStart(deps, state, error, lease);
}
