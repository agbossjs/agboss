import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { Command, interrupt, isGraphInterrupt } from "../../langchain-adapter/graph.js";
import { passWaitOf, withPassWait } from "../../run/pass-wait.js";
import { answersOpen, hasCutShort, isWaitingAt, resumeMapOf } from "./answered-interrupts.js";
import type { ExecutionGraph } from "./build.js";
import type { ChildGraph } from "./child.js";
import type { ChildEntered } from "./child-identity.js";
import {
  WRITTEN_MODES,
  asRootRun,
  atLeafCheckpoint,
  checkpointAt,
  isExecutionState,
  rootConfigOf,
  streamSubgraphChild,
  valuesWritten,
  type WrittenCheckpoint,
} from "./child-thread.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "./state.js";
import { hasGraphEnded } from "../../run/graph-end.js";
import { finishedTaskIdsOf } from "../../run/paused.js";
import { runTenantIdOf } from "../../infrastructure/checkpoint-threads.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";

/**
 * A child execution on its own thread (ADR-0022, #333 PR 1), awaited inside its parent's step
 * (S4 D2, the hybrid): its graph runs as a root graph on `<parentThreadId>/child/<id>` until it
 * ends — the parent goes on in the same pass, as before — or rests at a pause. A resting child
 * makes its parent's node interrupt with a **waiting marker** (`ChildWaiting`, never a pause: it
 * carries no `pauseId`); the tree rests as for any pause. A resume is one command for the tree: the
 * drain gives the marker the child's own resume map (`waiting-pauses.ts`), which the node forwards
 * to the child's thread on its next run; the child's end lets the parent go on.
 */

/** What a waiting marker says: the child it waits for and where its state is. */
export interface ChildWaiting {
  readonly waitingForChild: {
    readonly executionId: string;
    readonly thread: string;
    /** The parent's node: the child's graph is its registered subgraph (or its own, for a recursion). */
    readonly node: string;
    readonly isRecursive: boolean;
    /** Whether the child runs on any instance through `ChildExecutionQueueRepository` (#333 PR 4). */
    readonly remote?: boolean | undefined;
  };
}

/** A child's run on its own thread: its graph, its first state, its config, whether it is new. */
export interface OwnThreadRun {
  readonly graph: ExecutionGraph;
  /** The failure an earlier pass claimed (#596): repeated at once while the child has not ended. */
  readonly claimed?: unknown;
  readonly thread: string;
  readonly initial: ExecutionStateUpdate;
  readonly config: RunnableConfig;
  readonly isNew: boolean;
  readonly waiting: ChildWaiting;
  /** The tree's pauses: an answer may name a reassigned one by another id of its chain (#946). */
  readonly pauses?: PausedExecutionRepository | undefined;
  /** Called on a stream failure before `PassWait.settle()` waits, so a lost holder leaves the child's undo mark (#1850). */
  readonly onStreamError?: ((error: unknown) => Promise<void>) | undefined;
}

/** How a child's run on its own thread ended in this step. */
export type OwnThreadEnd =
  | {
      readonly kind: "ended";
      readonly state: ExecutionStateType;
      /** This call streamed the child to its end (#562): else it had ended before, only read. */
      readonly isOwn: boolean;
    }
  | {
      readonly kind: "failed";
      readonly error: unknown;
      readonly last?: ExecutionStateType;
      /**
       * The child had failed before this call (#562): an errored task on its thread at entry — an
       * earlier pass saw that failure; this call ran the step again and only repeats it.
       */
      readonly isRepeated: boolean;
    };

/** The child's last state streamed so far: kept when the child throws, for its record. */
interface Streamed {
  last?: ExecutionStateType;
  /** This call streamed the child's graph at least once (#562). */
  isStreamed?: boolean;
  /** The checkpoint this call's runs wrote last (#661). */
  written?: WrittenCheckpoint;
}

/** Streams the child's graph on its own thread, as a root graph, into `seen`. */
async function stream(
  run: OwnThreadRun,
  config: RunnableConfig,
  input: ExecutionStateUpdate | Command | null,
  seen: Streamed,
): Promise<void> {
  seen.isStreamed = true;
  const written = (seen.written ??= {});
  const childWait = passWaitOf(config)?.forChild(run.waiting.waitingForChild.executionId);
  // M2 (#1852): do not start a new child stream iteration once the parent pass began closing.
  if (childWait?.isClosing === true) throw childWait.closedError();
  const childConfig = withPassWait(config, childWait);
  await asRootRun(async () => {
    try {
      const chunks = await run.graph.stream(input, { ...childConfig, streamMode: WRITTEN_MODES });
      for await (const state of valuesWritten(chunks, written))
        if (isExecutionState(state)) seen.last = state;
    } catch (error) {
      await run.onStreamError?.(error);
      throw error;
    } finally {
      if (childWait !== undefined) await childWait.settle();
    }
  });
}

/**
 * The child's state on its own thread, and whether it rests (tasks left with an interrupt): at the
 * checkpoint this call wrote last, else at its thread's leaf (#661, `child-thread.ts`).
 */
async function snapshotOf(run: OwnThreadRun, config: RunnableConfig, seen: Streamed) {
  const at =
    seen.written?.id === undefined
      ? await atLeafCheckpoint(run.graph.checkpointer, config)
      : checkpointAt(config, seen.written);
  const snapshot = await run.graph.getState(at);
  // a task that already saved its result waits for nothing: LangGraph lists its old interrupt until
  // the superstep ends (#1090: a holder that took the answer lost the tree before its checkpoint)
  const finished = await finishedTaskIdsOf(run.graph.checkpointer, {
    runId: run.thread,
    tenantId: runTenantIdOf(config.configurable),
  });
  const interrupts = snapshot.tasks
    .filter((task) => !finished.has(task.id))
    .flatMap((task) => task.interrupts.filter((each) => each.id !== undefined));
  return { snapshot, rests: !hasGraphEnded(snapshot), interrupts };
}

/**
 * A re-entered child as an earlier pass left it: whether a task failed (its error in the
 * checkpoint), and whether it still rests — not ended, so a claimed failure (#596) is its end.
 */
async function reenteredOf(
  run: OwnThreadRun,
  config: RunnableConfig,
): Promise<{ readonly hasFailed: boolean; readonly rests: boolean }> {
  const { snapshot, rests } = await snapshotOf(run, config, {});
  return { hasFailed: snapshot.tasks.some((task) => task.error !== undefined), rests };
}

/**
 * One look at the child: its final state when it ended; else it is moved on — continued after a
 * crash, or, while it rests at a pause, the parent waits (the marker's interrupt) and on its next
 * run forwards the child's answers.
 */
async function movedOn(
  run: OwnThreadRun,
  config: RunnableConfig,
  seen: Streamed,
): Promise<ExecutionStateType | undefined> {
  const { snapshot, rests, interrupts } = await snapshotOf(run, config, seen);
  if (!rests) {
    const state = isExecutionState(snapshot.values) ? snapshot.values : seen.last;
    if (state === undefined) throw new TypeError(`${run.thread} ended without a state`);
    return state;
  }
  // stopped mid-step (a crash, a lost lease), itself or a child of its own: it goes on from its last checkpoint. Beside a branch
  // that waits too, once: what is left after this call's own run waits
  const isCutShort =
    !(await isWaitingAt(run.graph, config, interrupts)) ||
    (seen.isStreamed !== true && (await hasCutShort(run.graph, config, interrupts)));
  if (isCutShort) {
    await stream(run, config, null, seen);
    return undefined;
  }
  const answer: unknown = interrupt(run.waiting);
  const resume = resumeMapOf(answer);
  // an answer of an earlier wait of this node (replayed by LangGraph): the child is past it
  if (await answersOpen(run.graph, config, interrupts, resume, run.pauses))
    await stream(run, config, new Command({ resume }), seen);
  return undefined;
}

/**
 * The child run to its end in this step, or its parent's node interrupted with the waiting marker
 * while it rests (thrown by `interrupt()`: the parent's own pause). A re-entry continues it from
 * its own checkpoint — never from its first state again.
 */
export async function runOnOwnThread(run: OwnThreadRun): Promise<OwnThreadEnd> {
  const config = rootConfigOf(run.config, run.thread);
  const seen: Streamed = {};
  let isRepeated = false;
  try {
    if (run.isNew) await stream(run, config, run.initial, seen);
    else {
      const reentered = await reenteredOf(run, config);
      isRepeated = reentered.hasFailed;
      // a finish on its thread is its end; else a claimed failure is (#596), its step not run again
      if (run.claimed !== undefined && reentered.rests)
        return { kind: "failed", error: run.claimed, isRepeated: true };
    }
    for (;;) {
      const ended = await movedOn(run, config, seen);
      if (ended !== undefined)
        return { kind: "ended", state: ended, isOwn: seen.isStreamed === true };
    }
  } catch (error) {
    // the parent's own interrupt (the marker) rises as it is, never as the child's failure
    if (isGraphInterrupt(error)) throw error;
    const last = seen.last === undefined ? {} : { last: seen.last };
    return { kind: "failed", error, ...last, isRepeated };
  }
}

/** What a child's end needs of its entry: its first state, its config, its identity and node. */
export interface ChildEndRun {
  readonly initial: ExecutionStateUpdate;
  /** The failure an earlier pass claimed (#596). */
  readonly claimed?: unknown;
  readonly config: RunnableConfig;
  readonly entered: ChildEntered;
  readonly node: string;
  readonly pauses?: PausedExecutionRepository | undefined;
  readonly onStreamError?: ((error: unknown) => Promise<void>) | undefined;
}

/** The child's graph run to its end: on its own thread (ADR-0022), or an old child's subgraph way. */
export async function childEndOf(
  child: Pick<ChildGraph, "graph" | "isRecursive">,
  run: ChildEndRun,
): Promise<{
  readonly state?: ExecutionStateType;
  readonly error?: unknown;
  readonly failed: boolean;
  /** Whether this pass announces the child's end (#562, `assertAnnouncing`, `child-failure.ts`). */
  readonly announces: boolean;
}> {
  const { thread, isNew, identity } = run.entered;
  if (thread !== undefined) {
    const waiting = {
      waitingForChild: {
        executionId: identity.executionId,
        thread,
        node: run.node,
        isRecursive: child.isRecursive,
      },
    };
    const end = await runOnOwnThread({
      graph: child.graph,
      thread,
      initial: run.initial,
      config: run.config,
      isNew,
      waiting,
      claimed: run.claimed,
      pauses: run.pauses,
      onStreamError: run.onStreamError,
    });
    if (end.kind === "ended") return { state: end.state, failed: false, announces: end.isOwn };
    // a failure an earlier pass saw is not announced again when the re-run step fails again
    const last = end.last === undefined ? {} : { state: end.last };
    return { error: end.error, ...last, failed: true, announces: !end.isRepeated };
  }
  // started before ADR-0022 (S4 D6): its state is the subgraph checkpoint under its task
  return streamSubgraphChild(child.graph, run.initial, run.config);
}
