import type { Class } from "../components/injection.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { isOpenRoot } from "../infrastructure/root-queue-results.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import { remoteChildSignals } from "../flow/runtime/remote/remote-child-signals.js";
import { withdrawnRoot, type QueuedInterruptParts } from "./cancel-queued.js";
import { TreeGone } from "../infrastructure/tree-gone.js";
import { writeCancelRequest } from "./cancel-requests.js";
import { checkedRequest, requestOf } from "./enqueue-checks.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import {
  droppedBlobs,
  keptSnapshot,
  recordedRoot,
  replayedWrites,
  savedRow,
  threadAfterRow,
} from "./enqueue-recorded.js";
import { closedUnused, openedRoot, type OpenedRoot } from "./enqueue-row.js";
import type { EnqueuedExecution, EnqueueOptions } from "./enqueue-types.js";
import { queuedTurnOf } from "./queued-record.js";
import { withReservedExecutionId } from "./tree-control.js";
import { triggeredRoot, type TriggerRequest } from "./triggered-root.js";

/**
 * The roots a schedule starts (#1615): the same checks, budgets, files, row and record as `app.enqueue` gives a root, in two
 * halves, so that the id is known — and reserved in the schedule's row — before the queue holds anything under it. The row
 * carries the slot's key: of two roots of one slot the queue takes one.
 */

/** A slot to be started. */
export interface ScheduledRequest {
  readonly start: Class;
  readonly input: unknown;
  /** The schedule's `tenant`, as declared. */
  readonly tenant: unknown;
  readonly slotKey: string;
  /**
   * The slot was kept in the schedule's row for later: it may have been given up under another id, whose cancelled row still has
   * the slot key. Its key ends with its own id.
   */
  readonly isKeptSlot?: boolean | undefined;
  /** The id a reservation names already: the fire of an instance that died is finished under it. */
  readonly executionId?: string | undefined;
  /** The end of the claim it is opened under, by the store's time: queued later it might start a slot that others finished. */
  readonly enqueueUntil: Date;
}

export interface NamedRoot {
  readonly tenantId: string;
  readonly executionId: string;
}

/** What came of opening a slot's root. */
export type ScheduledOpening =
  | { readonly kind: "opened"; readonly root: OpenedRoot }
  /** The tree of the id a reservation names was erased meanwhile: nothing can be opened, or run, under it. */
  | { readonly kind: "erased"; readonly executionId: string }
  /** It was queued under that id before, ran, and was collected. */
  | { readonly kind: "queued"; readonly executionId: string };

/** What came of queueing a slot's root. */
export type ScheduledOutcome =
  /** This very root starts the slot. */
  | { readonly kind: "queued" }
  /** Another root started it; `undefined`: one of another tenant, which the schedule belonged to before. */
  | { readonly kind: "taken"; readonly executionId: string | undefined }
  /** The claim was over before the queue had the root: it is not queued, and the slot is the next claimer's. */
  | { readonly kind: "late" }
  /** The root's tree was erased: it never runs. */
  | { readonly kind: "erased" };

export type GivenUpRoot = "given-up" | "queued" | "erased";

/** The calls of one workflow for the schedules that start it. */
export interface ScheduledRoots {
  /** Checked, its id claimed, its budgets opened, its files stored: nothing is queued yet. */
  open(request: ScheduledRequest): Promise<ScheduledOpening>;
  /** Queued under its slot; asked again with the same root it answers the same. */
  enqueue(root: OpenedRoot): Promise<ScheduledOutcome>;
  /** The files of a root that will not be queued, deleted, and its id closed (best effort). */
  drop(root: OpenedRoot): Promise<void>;
  /**
   * A reserved root nobody queued, given up: its tree is cancelled first, durably, so that an enqueue that comes late starts
   * nothing, and a row that came meanwhile is withdrawn. `queued`: the root was there after all, and a worker has or had it. `erased`:
   * its tree was erased, which refuses a late enqueue as the cancel would.
   */
  giveUp(root: NamedRoot): Promise<GivenUpRoot>;
}

/** The same with a run that no slot starts. */
export interface ScheduleStarts extends ScheduledRoots {
  /** A run of no slot, an operator's: queued and answered as `app.enqueue` does. */
  trigger(request: TriggerRequest): Promise<EnqueuedExecution>;
}

/** What the roots of a schedule need of their workflow. */
export interface ScheduledRootParts extends EnqueueParts {
  readonly interrupt: QueuedInterruptParts;
}

const callOf = ({ tenant }: Pick<ScheduledRequest, "tenant">): EnqueueOptions =>
  (tenant === undefined ? {} : { tenant }) as EnqueueOptions;

async function openedRequest(
  parts: ScheduledRootParts,
  { start, input, tenant, executionId, enqueueUntil, ...slot }: ScheduledRequest,
): Promise<OpenedRoot> {
  const call = callOf({ tenant });
  const requested = requestOf(call);
  const checked = await parts.admit(requested, () => checkedRequest(parts, start, input, call));
  const own =
    executionId === undefined ? parts : { ...parts, newRunId: () => Promise.resolve(executionId) };
  // under an id a reservation names, others may have queued this very root: what is stored of it is not this call's to delete
  const opening = executionId === undefined ? call : withReservedExecutionId(call, executionId);
  const root = await openedRoot(own, opening, checked, requested);
  const scheduleSlotKey =
    slot.isKeptSlot === true ? `${slot.slotKey}:${root.executionId}` : slot.slotKey;
  return { ...root, row: { ...root.row, scheduleSlotKey, enqueueUntil } };
}

/** The files of a root that no claimer can start any more, whoever stored them. */
const neverRuns = (parts: ScheduledRootParts, root: NamedRoot): Promise<void> =>
  droppedBlobs(parts, { ...root, isReserved: false });

/**
 * What became of a reserved root whose own tree the stores refuse: an erased one and one that ran and was collected are refused
 * alike (#1689), and only the lease store knows which it was. When it does not, nothing is decided: the look fails, the reservation
 * stays, and the next claimer asks again under the same id.
 */
async function goneAs(
  { treeGoneOf }: ScheduledRootParts,
  { tenantId, executionId }: NamedRoot,
): Promise<"erased" | "queued"> {
  const gone = await treeGoneOf({ tenantId, executionId });
  if (gone === undefined)
    throw new Error(
      `the stores refuse root ${executionId} as gone, and whether it was erased or ran is unknown`,
    );
  return gone === TreeGone.Erased ? "erased" : "queued";
}

/** Every store refuses a write for an erased tree: under a reserved id that is an answer, for no look after this one is answered better. */
async function openedScheduled(
  parts: ScheduledRootParts,
  request: ScheduledRequest,
): Promise<ScheduledOpening> {
  try {
    return { kind: "opened", root: await openedRequest(parts, request) };
  } catch (error) {
    const { executionId } = request;
    // an id of this call's own is known to nobody: the next look opens another
    if (executionId === undefined || !(error instanceof ExecutionError.Erased)) throw error;
    const tenantId = requestOf(callOf(request)).tenantId ?? DEFAULT_TENANT_ID;
    return { kind: await goneAs(parts, { tenantId, executionId }), executionId };
  }
}

/**
 * Opened, and its slot not reserved: nobody else ever knew its own id, so it is closed and its fence row goes with a later sweep
 * (#1689). An id a reservation names is others' as well.
 */
async function dropped(parts: ScheduledRootParts, root: OpenedRoot): Promise<void> {
  await droppedBlobs(parts, root);
  if (!root.isReserved) await closedUnused(parts, {}, root);
}

async function enqueuedScheduled(
  parts: ScheduledRootParts,
  root: OpenedRoot,
): Promise<ScheduledOutcome> {
  const record = await queuedTurnOf(parts.deps, root);
  // the reservation is written: a claimer after this one may be starting the slot under this very id, so a failed save keeps its files
  const outcome = await savedRow(parts, { ...root, isReserved: true });
  switch (outcome.kind) {
    case "enqueued":
      // as `app.enqueue` does: a later build reads it to start the root
      await keptSnapshot(parts, outcome.row);
      await threadAfterRow(parts, root);
      await recordedRoot(parts, { ...root, row: outcome.row }, record);
      return { kind: "queued" };
    case "replayed":
      // an instance queued this very root before: its row stands, with what it may not have written
      if (isOpenRoot(outcome.row)) {
        await keptSnapshot(parts, outcome.row);
        await replayedWrites(parts, outcome.row);
      }
      // it may have died before it woke the workers (#1865)
      if (outcome.row.status === ExecutionRecordStatus.Queued) remoteChildSignals.rootQueued();
      return { kind: "queued" };
    case "ended":
      // this very root started the slot, ran and is over (#1689): the slot is fired, and the files are its execution's
      return { kind: "queued" };
    case "slot-taken":
      await neverRuns(parts, root);
      return { kind: "taken", executionId: outcome.executionId };
    case "late":
      // its files stay: they are the execution's, and the next claimer may be starting it under this very id
      return { kind: "late" };
    case "erased":
      // its own tree, or the erased root that holds its slot
      await neverRuns(parts, root);
      return { kind: "erased" };
    case "conflict":
      throw new Error(
        `unreachable: the root queue answered conflict to a root with no business key (${root.executionId})`,
      );
  }
}

async function givenUp(parts: ScheduledRootParts, root: NamedRoot): Promise<GivenUpRoot> {
  try {
    return await cancelledRoot(parts, root);
  } catch (error) {
    // a tree that is gone takes no mark and needs none: its fence refuses the late enqueue
    if (!(error instanceof ExecutionError.Erased)) throw error;
    const gone = await goneAs(parts, root);
    if (gone === "erased") await neverRuns(parts, root);
    return gone;
  }
}

async function cancelledRoot(parts: ScheduledRootParts, root: NamedRoot): Promise<GivenUpRoot> {
  const { tenantId, executionId } = root;
  const tree = { tenantId, rootExecutionId: executionId };
  await writeCancelRequest(parts.cancel, tree, {
    requestedAt: parts.clock.now().toISOString(),
    ownerId: null,
  });
  const row = await parts.rootQueue.findByTenantIdAndExecutionId(tenantId, executionId);
  if (row === undefined) {
    // its id is not closed: the mark must outlive whatever an instance that stalled may still queue, and a closed id's is collected
    await neverRuns(parts, root);
    return "given-up";
  }
  // it was queued between the caller's look and the mark: withdrawn, or left to the worker that claimed it and reads the mark
  if (await withdrawnRoot(parts.interrupt, tree, {})) return "given-up";
  // erased since the caller's look: its row only keeps the slot (#1689), and nothing runs
  const left = await parts.rootQueue.findByTenantIdAndExecutionId(tenantId, executionId);
  if (left?.erased !== true) return "queued";
  await neverRuns(parts, root);
  return "erased";
}

export const scheduledRootsOf = (parts: ScheduledRootParts): ScheduleStarts => ({
  open: (request) => openedScheduled(parts, request),
  enqueue: (root) => enqueuedScheduled(parts, root),
  drop: (root) => dropped(parts, root),
  giveUp: (root) => givenUp(parts, root),
  trigger: (request) => triggeredRoot(parts, request),
});
