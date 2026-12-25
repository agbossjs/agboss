import { createHash } from "node:crypto";
import type { BaseCheckpointSaver, CheckpointTuple } from "../langchain-adapter/checkpoints.js";
import type { ExecutionGraph } from "../flow/runtime/build.js";
import { childGraphOf, childThreadIn, waitingForOf } from "../flow/runtime/child-thread.js";
import type { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import { UNFINISHED_WRITES, runConfig } from "../run/paused.js";

/**
 * Where an execution stands, to tell whether it moved between two takeovers (#1878). The head checkpoint of its own thread is not enough: a
 * child in the same process writes to a thread of its own, an agent's loop under its step, and a finished branch only adds its writes, all
 * while that head stands still. So the position is the head and its finished tasks, and the same below every task in progress.
 */
export interface ExecutionPosition {
  /** Two equal digests: nothing was finished in between. */
  readonly digest: string;
  /** Whether all that is in progress only waits: for a pause, or for a child another worker runs. */
  readonly isIdle: boolean;
  /** The steps that work, by their names in the graph: none before the first checkpoint. */
  readonly steps: readonly string[];
}

export interface PositionSources {
  readonly tenantId: string;
  /** Whether the pause an interrupt names has no answer yet (`pendingPausesOf`): a step that took its answer works. */
  readonly isPending: (interruptValue: unknown) => boolean;
  /** Tells a child that another worker runs from one of this process; absent: none is remote. */
  readonly queue?: Pick<ChildExecutionQueueRepository, "findByTenantIdAndExecutionId"> | undefined;
}

type Snapshot = Awaited<ReturnType<ExecutionGraph["getState"]>>;
type Task = Snapshot["tasks"][number];

/** One thread's part of the position, and whether something in it works. */
interface Part {
  readonly at: readonly unknown[];
  readonly isWorking: boolean;
  readonly steps: readonly string[];
}

/** The tasks read at once: a step may have hundreds of branches. */
const TASKS_AT_ONCE = 16;

const OPEN: ReadonlySet<string> = new Set([
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
]);

/** The checkpoint and how much was written since: an answer given to a pause is news too. */
const headOf = (tuple: CheckpointTuple | undefined): readonly [string | null, number] => [
  tuple?.checkpoint.id ?? null,
  tuple?.pendingWrites?.length ?? 0,
];

const settledOf = (tuple: CheckpointTuple | undefined): readonly string[] => {
  const writes = tuple?.pendingWrites ?? [];
  const done = writes.filter(([, channel]) => !UNFINISHED_WRITES.has(channel));
  return [...new Set(done.map(([taskId]) => taskId))].sort();
};

const childIdIn = (values: unknown): string | undefined => {
  const child: unknown =
    typeof values === "object" && values !== null ? Reflect.get(values, "child") : undefined;
  const id: unknown =
    typeof child === "object" && child !== null ? Reflect.get(child, "executionId") : undefined;
  return typeof id === "string" ? id : undefined;
};

/** The child's thread a task's own waiting marker names (ADR-0022). */
const waitedThreadOf = (task: Task): string | undefined =>
  task.interrupts.map(({ value }) => waitingForOf(value)?.thread).find(Boolean);

class PositionWalk {
  constructor(
    private readonly sources: PositionSources,
    private readonly saver: BaseCheckpointSaver,
  ) {}

  async thread(graph: ExecutionGraph, threadId: string): Promise<Part> {
    const config = runConfig(threadId, this.sources.tenantId);
    const tuple = await this.saver.getTuple(config);
    const settled = settledOf(tuple);
    const { tasks } = await graph.getState(config);
    const open = tasks.filter((task) => !settled.includes(task.id));
    const parts: Part[] = [];
    for (let from = 0; from < open.length; from += TASKS_AT_ONCE) {
      const some = open.slice(from, from + TASKS_AT_ONCE);
      parts.push(...(await Promise.all(some.map((task) => this.#task(graph, threadId, task)))));
    }
    return {
      at: [headOf(tuple), settled, parts.map((part) => part.at)],
      isWorking: parts.length === 0 || parts.some((part) => part.isWorking),
      steps: parts.flatMap((part) => part.steps),
    };
  }

  async #task(graph: ExecutionGraph, threadId: string, task: Task): Promise<Part> {
    const config = runConfig(threadId, this.sources.tenantId, undefined, {
      checkpoint_ns: `${task.name}:${task.id}`,
    });
    const tuple = await this.saver.getTuple(config);
    const values: unknown = tuple?.checkpoint.channel_values;
    const childThread = childThreadIn(values) ?? waitedThreadOf(task);
    if (childThread !== undefined) return this.#child(graph, task, childThread, childIdIn(values));
    const isWaiting = task.interrupts.some(({ value }) => this.sources.isPending(value));
    // an agent's loop has checkpoints of its own under its step
    const at = [task.id, headOf(tuple), settledOf(tuple)];
    return { at, isWorking: !isWaiting, steps: isWaiting ? [] : [task.name] };
  }

  async #child(
    graph: ExecutionGraph,
    task: Task,
    thread: string,
    executionId: string | undefined,
  ): Promise<Part> {
    const { queue, tenantId } = this.sources;
    const row =
      executionId === undefined
        ? undefined
        : await queue?.findByTenantIdAndExecutionId(tenantId, executionId);
    // another worker's: it has takeovers of its own, and its parent only waits
    if (row !== undefined) {
      const isWorking = !OPEN.has(row.status);
      return { at: [thread, row.status], isWorking, steps: isWorking ? [task.name] : [] };
    }
    const own =
      (await childGraphOf(graph, { thread, node: task.name, isRecursive: false })) ?? graph;
    const part = await this.thread(own, thread);
    return { ...part, at: [thread, part.at] };
  }
}

/** The position of the execution on `threadId`; `undefined` when it cannot be read: the caller then takes it for progress. */
export async function positionOf(
  sources: PositionSources,
  graph: ExecutionGraph,
  threadId: string,
): Promise<ExecutionPosition | undefined> {
  const saver = graph.checkpointer;
  if (typeof saver !== "object") return undefined;
  try {
    const part = await new PositionWalk(sources, saver).thread(graph, threadId);
    const digest = createHash("sha256").update(JSON.stringify(part.at)).digest("base64url");
    return { digest: digest.slice(0, 22), isIdle: !part.isWorking, steps: part.steps };
  } catch {
    return undefined;
  }
}
