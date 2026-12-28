import { undoOf } from "../../flow/analyse/compensation.js";
import { asRootRun } from "../../flow/runtime/child-thread.js";
import {
  entriesInCheckpoint,
  type CheckpointEntries,
} from "../../flow/runtime/compensation/checkpoint-entries.js";
import { placeOf, placeOfEntry, stepTextOf } from "../../flow/runtime/compensation/step-place.js";
import type { UnknownEffect } from "../../flow/runtime/compensation/unknown-effects.js";
import type { ExecutionStateType } from "../../flow/runtime/state.js";
import { decodedRun } from "../../flow/runtime/remote/remote-child-run.js";
import type { GraphDeps } from "../../graph/deps.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import { runConfig } from "../../run/paused.js";
import { readingGraphOf } from "../../run/run-budgets.js";
import { depsOfNamespace } from "../compensation/tree-undo-sites.js";
import type { ChildRegistry } from "./child-registry.js";

/**
 * What a queued child whose worker was lost may have done (#1850): the undoable actions that were next in its newest
 * checkpoint and left no word there. One may not have begun; that it did cannot be told, so it counts all the same. A child
 * without a checkpoint ran nothing: a pass writes its first one before its first step. Only the entry a success opens says
 * how such an action ended: another worker that runs it again and fails, or is stopped, knows nothing of the first attempt.
 */

/** The channel of a task's write that ends nothing: the answer it was resumed with. */
const RESUME = "__resume__";

/** The channel of a task's write that says it threw, and what it keeps of the error. */
const THROWN = "__error__";

/**
 * The errors a step ends with because it was told to stop, by their names: LangGraph writes them for a step like any failure.
 * They say nothing of what it did: one whose action succeeded after the abort is written so too, its entry with its instance.
 */
export const TOLD_TO_STOP: ReadonlySet<unknown> = new Set([
  "AbortError",
  "ApplicationStoppingError",
  "ExecutionCancelledError",
  "ExecutionLeaseLostError",
  "ExecutionPauseFencedError",
  "ExecutionPausedError",
  "ExecutionStopFencedError",
  "ExecutionStoppedError",
]);

/**
 * The errors a step ends with because its tree is held, by their names (#1458): it runs again once the hold is lifted, and
 * the holder that runs it then may be lost in it as well. What it left says nothing of that run.
 */
export const HELD_AT_STEP: ReadonlySet<unknown> = new Set([
  "CallOutcomeUnknownError",
  "CheckpointUnsealError",
  "EffectOutcomeUnknownError",
  "HeldStepError",
  "ModelSnapshotMismatchError",
  "RequiredInputMissingError",
  "RestoredValueInvalidError",
  "SkippedUndoOutputNeededError",
  "TakeoverLimitError",
  "VariantUnavailableError",
]);

/** Whether a write says how its task ended. */
const isEnd = (channel: string, value: unknown): boolean => {
  if (channel === RESUME) return false;
  if (channel !== THROWN) return true;
  const name = typeof value === "object" && value !== null && "name" in value ? value.name : "";
  return !TOLD_TO_STOP.has(name) && !HELD_AT_STEP.has(name);
};

/** The tasks of a checkpoint's superstep that wrote how they ended: their worker lived to tell. */
async function endedTasksAt(
  saver: BaseCheckpointSaver,
  at: CheckpointEntries["at"],
): Promise<ReadonlySet<string>> {
  const writes = (await saver.getTuple(at))?.pendingWrites ?? [];
  return new Set(
    writes.filter(([, channel, value]) => isEnd(channel, value)).map(([taskId]) => taskId),
  );
}

/** An undoable step under way: its place in the tree, the same each time it runs. */
export interface EffectUnderWay {
  readonly place: string;
  readonly effect: UnknownEffect;
  /** Its lost run had recorded a call of `OutboundCalls`: what became of that call says what the run did. */
  readonly hasCalled?: true;
}

/** What a child's newest checkpoint says of its undoable steps. */
export interface ChildEffects {
  readonly underWay: readonly EffectUnderWay[];
  /** The places of the steps that succeeded, undone since or not. */
  readonly succeeded: ReadonlySet<string>;
}

/** What is read of the state a task starts from. */
type TaskState = Partial<Pick<ExecutionStateType, "visits" | "launch">>;

/** The place of a checkpoint's next task, and its step and visit: a launch dispatches its branches in the order of its ticket. */
function taskAt(
  executionId: string,
  { launch, visits }: TaskState,
  task: { readonly name: string; readonly path?: readonly unknown[] | undefined },
): { readonly place: string; readonly step: string } {
  const dispatched = task.path?.[1];
  const branch = typeof dispatched === "number" ? launch?.branches[dispatched] : undefined;
  if (
    launch === undefined ||
    // Stryker disable next-line ConditionalExpression: null?.node is undefined so branch?.node !== task.name handles null
    launch === null ||
    branch?.node !== task.name
  ) {
    const visit = (visits?.[task.name] ?? 0) + 1;
    return {
      place: placeOf(executionId, [task.name, visit]),
      step: stepTextOf(task.name, visit),
    };
  }
  return {
    place: placeOf(executionId, [launch.launchId, branch.index]),
    step: stepTextOf(branch.nodeId, branch.visitNumber),
  };
}

/** The undoable actions one execution had under way. */
async function underWayIn(
  deps: GraphDeps<string>,
  saver: BaseCheckpointSaver,
  { at, executionId }: CheckpointEntries,
): Promise<readonly EffectUnderWay[]> {
  const snapshot = await asRootRun(() => readingGraphOf(deps).getState(at));
  const ended = await endedTasksAt(saver, at);
  return snapshot.tasks.flatMap((task) => {
    if (ended.has(task.id) || task.interrupts.length > 0) return [];
    const undoable = undoOf(deps.graph.nodes.get(task.name)?.component);
    if (undoable === undefined) return [];
    const { place, step } = taskAt(executionId, snapshot.values as TaskState, task);
    return [{ place, effect: { name: undoable.action.options.name, executionId, step } }];
  });
}

/** The executions the lost holder ran: its own, not one queued below it, which has a worker of its own. */
function ownOf(
  found: readonly CheckpointEntries[],
  executionId: string,
  queued: ReadonlySet<string>,
): readonly CheckpointEntries[] {
  const others = found.filter(
    (each) => each.executionId !== executionId && queued.has(each.executionId),
  );
  return found.filter(
    (each) =>
      !others.some(
        (other) =>
          each.namespace === other.namespace || each.namespace.startsWith(`${other.namespace}|`),
      ),
  );
}

/** A run whose holder may be lost: a queued child's under its worker, or a root's under its instance (#1850). */
export interface HeldRun {
  readonly deps: GraphDeps<string>;
  readonly saver: BaseCheckpointSaver;
  readonly tenantId: string;
  /** The checkpoint thread of the run. */
  readonly thread: string;
  readonly executionId: string;
  readonly rootExecutionId: string;
}

/** The undoable steps of a run's own executions, by its newest checkpoint. */
export async function runEffectsOf(
  { deps, saver, tenantId, thread, executionId, rootExecutionId }: HeldRun,
  queued: ReadonlySet<string>,
): Promise<ChildEffects> {
  const found = await entriesInCheckpoint(saver, runConfig(thread, tenantId), rootExecutionId);
  const lists = await Promise.all(
    ownOf(found, executionId, queued).map((each) =>
      underWayIn(depsOfNamespace(deps, each.namespace), saver, each),
    ),
  );
  const succeeded = new Set(found.flatMap((each) => each.entries).map(placeOfEntry));
  // what the holder kept before it was lost: its action succeeded, its step had yet to write
  const underWay = lists.flat().filter(({ place }) => !succeeded.has(place));
  return { underWay, succeeded };
}

/** The undoable steps of the child, by its newest checkpoint; `undefined` when it cannot be read. */
export async function childEffectsOf(
  parts: {
    readonly registry: Pick<ChildRegistry, "depsOf">;
    readonly serde: Parameters<typeof decodedRun>[0];
  },
  row: QueuedChildExecution,
  /** The executions of the tree that have a queue row. */
  queued: ReadonlySet<string>,
): Promise<ChildEffects | undefined> {
  try {
    const deps = parts.registry.depsOf(row.workflow);
    const saver = deps?.pause?.checkpointer;
    if (
      deps === undefined ||
      // Stryker disable next-line ConditionalExpression: reading undefined saver inside try throws and catch returns undefined
      saver === undefined
    )
      return undefined;
    const { thread } = await decodedRun(parts.serde, row.run);
    const { tenantId, executionId, rootExecutionId } = row;
    const run = { deps, saver, tenantId, thread, executionId, rootExecutionId };
    return await runEffectsOf(run, queued);
  } catch {
    return undefined;
  }
}
