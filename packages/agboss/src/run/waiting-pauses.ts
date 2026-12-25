import { assignmentOf } from "../channels/pause-assignment.js";
import { z } from "zod";
import type { ExecutionGraph } from "../flow/runtime/build.js";
import {
  PauseStatus,
  type PausedExecutionRepository,
  type PauseRecord,
} from "../infrastructure/paused-execution.repository.js";
import { PauseKind, type WaitingPause } from "../pause/index.js";
import { isApprovalPause, pauseRespondentOf } from "../infrastructure/pause-record.js";
import { copyOf } from "../infrastructure/instants.js";
import { copiedTrail } from "../infrastructure/pause-copies.js";
import { finishedTaskIdsOf, runConfig } from "./paused.js";
import { childGraphOf, waitingForOf } from "../flow/runtime/child-thread.js";

/**
 * Where an execution waits (#267 AC1): every `interrupt()` of its pending superstep — a paused
 * branch does not stop its siblings, so the execution rests only when nothing else can move, with
 * one interrupt per waiting step — and the pause record each one carries.
 */

/**
 * The pause that is live now for the pause an interrupt names (#946): a reassigned pause is moved
 * to its replacement (`reassignedTo`), which may be moved again — the checkpoint keeps the first id
 * while the live pause is the last of the chain. The record itself when it was never reassigned; when
 * a link is missing (a record removed), the last record found; `undefined` only for an id no record has.
 * A chain that loops (never written) ends at the first record seen again.
 */
export function livePauseOf(
  byId: ReadonlyMap<string, PauseRecord>,
  pauseId: string,
): PauseRecord | undefined {
  const seen = new Set<string>();
  let current = byId.get(pauseId);
  while (current?.reassignedTo !== undefined && !seen.has(current.pauseId)) {
    seen.add(current.pauseId);
    const next = byId.get(current.reassignedTo);
    if (next === undefined) break;
    current = next;
  }
  return current;
}

/** One interrupt of the pending superstep: LangGraph's id and the pause it is. */
export interface WaitingInterrupt {
  readonly interruptId: string;
  readonly pauseId: string;
  /**
   * The waiting markers above it (ADR-0022): the interrupt ids, from the root's down, of the
   * parents' nodes that wait for the child it is in — empty for a pause of the tree's own thread
   * (a child of the old layout too: its interrupt is the root's).
   */
  readonly via: readonly string[];
}

/** What the pause step puts in an interrupt (`pause.ts`), read back at the LangGraph boundary. */
const PauseInterrupt = z.object({ pauseId: z.string() });

/** Every pause interrupt of one thread's pending superstep, a waiting marker followed to its child. */
async function interruptsIn(
  graph: ExecutionGraph,
  run: { readonly runId: string; readonly tenantId: string },
  via: readonly string[],
  found: Map<string, WaitingInterrupt>,
): Promise<void> {
  const snapshot = await graph.getState(runConfig(run.runId, run.tenantId));
  const finished = await finishedTaskIdsOf(graph.checkpointer, run);
  const waitingTasks = snapshot.tasks.filter((task) => !finished.has(task.id));
  for (const { id, value } of waitingTasks.flatMap((task) => task.interrupts)) {
    if (id === undefined) continue;
    const carried = PauseInterrupt.safeParse(value);
    if (carried.success) {
      found.set(id, { interruptId: id, pauseId: carried.data.pauseId, via });
      continue;
    }
    const waiting = waitingForOf(value);
    const child = waiting === undefined ? undefined : await childGraphOf(graph, waiting);
    if (waiting !== undefined && child !== undefined)
      await interruptsIn(
        child,
        { runId: waiting.thread, tenantId: run.tenantId },
        [...via, id],
        found,
      );
  }
}

/**
 * Every interrupt of the execution's pending superstep that carries a pause, each once — and, below
 * a waiting marker, every one of the child's own thread (ADR-0022), at any depth.
 */
export async function waitingInterruptsOf(
  graph: ExecutionGraph,
  run: { readonly runId: string; readonly tenantId: string },
): Promise<readonly WaitingInterrupt[]> {
  const found = new Map<string, WaitingInterrupt>();
  await interruptsIn(graph, run, [], found);
  return [...found.values()];
}

/** A pause record as the execution's result lists it: an approval's, or a question's (#659). */
export function waitingPauseOf(pause: PauseRecord): WaitingPause {
  const site = {
    pauseId: pause.pauseId,
    respondent: pauseRespondentOf(pause),
    step: pause.step,
    target: pause.target,
    ...(pause.channel === undefined ? {} : { channel: pause.channel }),
    childExecutionId: pause.executionId === pause.rootExecutionId ? undefined : pause.executionId,
    itemIndex: pause.itemIndex,
    input: pause.input,
    ...assignmentOf(pause),
    ...(pause.externalRef === undefined ? {} : { externalRef: pause.externalRef }),
    trail: copiedTrail(pause.trail),
    ...(pause.expiresAt === undefined ? {} : { expiresAt: copyOf(pause.expiresAt) }),
  };
  return isApprovalPause(pause)
    ? { ...site, kind: PauseKind.Approval, toolCall: pause.toolCall }
    : { ...site, kind: PauseKind.ExternalTask };
}

/** What the execution's tree waits for: the pending pauses its interrupts carry, in their order. */
export async function waitingPausesOf(
  graph: ExecutionGraph,
  pauses: PausedExecutionRepository,
  tree: { readonly tenantId: string; readonly runId: string },
): Promise<readonly WaitingPause[]> {
  const interrupts = await waitingInterruptsOf(graph, tree);
  const records = await pauses.findAllByTenantIdAndRootExecutionId(tree.tenantId, tree.runId);
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  return interrupts.flatMap(({ pauseId }) => {
    const pause = livePauseOf(byId, pauseId);
    return pause?.status === PauseStatus.Pending ? [waitingPauseOf(pause)] : [];
  });
}

/** Which pauses a pass has handled: those it took, those it is about to answer or withdraw. */
export interface PassPauses {
  /** The resolved pauses the pass took: their loops went on. */
  readonly taken?: ReadonlySet<string>;
  /** The pauses the pass is about to answer or withdraw: their loops still wait at them. */
  readonly answering?: ReadonlySet<string>;
}

/** A pause its loop still waits in: no decision yet, one recorded that no pass took, or answered now. */
const isOpenPause = (record: PauseRecord, pass: PassPauses): boolean =>
  record.status === PauseStatus.Pending ||
  ((record.status === PauseStatus.Resolved || record.status === PauseStatus.Taken) &&
    pass.taken?.has(record.pauseId) !== true) ||
  pass.answering?.has(record.pauseId) === true;

/**
 * Whether an interrupt's value is a pause its loop still waits in. LangGraph lists a task's
 * interrupts until its superstep ends, so a branch that took its decision in this pass (`taken`:
 * `Taken` only once the pass returned) still shows its old interrupt — its loop went on, and what
 * it spent is the flow's or its new pause's.
 */
export async function openPausesOf(
  pauses: PausedExecutionRepository,
  tree: { readonly tenantId: string; readonly runId: string },
  pass: PassPauses = {},
): Promise<(interruptValue: unknown) => boolean> {
  const records = await pauses.findAllByTenantIdAndRootExecutionId(tree.tenantId, tree.runId);
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  const open = new Set(
    records.filter((record) => isOpenPause(record, pass)).map((record) => record.pauseId),
  );
  return (interruptValue) => {
    const carried = PauseInterrupt.safeParse(interruptValue);
    // a reassigned approval's loop still sleeps: it waits at the live pause of its chain (#946)
    const live = carried.success ? livePauseOf(byId, carried.data.pauseId) : undefined;
    return live !== undefined && open.has(live.pauseId);
  };
}

/**
 * Whether an interrupt's value names a pause that has no answer yet (#1616). LangGraph lists the interrupt until its step ends: a step that
 * went on with its answer shows it still, and works. A value that names no pause waits.
 */
export async function pendingPausesOf(
  pauses: PausedExecutionRepository,
  tree: { readonly tenantId: string; readonly runId: string },
): Promise<(interruptValue: unknown) => boolean> {
  const records = await pauses.findAllByTenantIdAndRootExecutionId(tree.tenantId, tree.runId);
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  return (interruptValue) => {
    const carried = PauseInterrupt.safeParse(interruptValue);
    if (!carried.success) return true;
    return livePauseOf(byId, carried.data.pauseId)?.status === PauseStatus.Pending;
  };
}
