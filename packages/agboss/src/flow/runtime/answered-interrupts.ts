import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { runTenantIdOf } from "../../infrastructure/checkpoint-threads.js";
import { parsedStoredJson } from "../../infrastructure/stored-step.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import { finishedTaskIdsOf, runConfig } from "../../run/paused.js";
import type { ExecutionGraph } from "./build.js";
import {
  asRootRun,
  atLeafCheckpoint,
  childGraphOf,
  rootConfigOf,
  waitingForOf,
} from "./child-thread.js";
import { isSamePause } from "./pause-chain.js";

/**
 * Whether a forwarded resume map answers what a child waits at now. LangGraph gives a node that waits again its
 * earlier answers first, and its interrupt id does not tell them apart: LangGraph 1.4 gives every interrupt of one task
 * the same id. So an answer is matched by the pause it names, at any depth: an earlier one would run the child once
 * more for nothing, and count another reply's spend as that pass's. A pause given to another person has several ids
 * (#946), and any of them names it: the child's interrupt may carry one, the map another.
 */

/** An interrupt as a snapshot lists it: LangGraph's id, and the pause or the waiting marker it carries. */
export interface OpenInterrupt {
  readonly id?: string | undefined;
  readonly value?: unknown;
}

/** A forwarded resume map, read from the marker's answer (the drain wrote it as JSON). */
export function resumeMapOf(answer: unknown): Readonly<Record<string, string>> {
  if (typeof answer !== "string") return {};
  const parsed = parsedStoredJson({ what: "forwarded resume map", text: answer });
  if (typeof parsed !== "object" || parsed === null) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** The interrupts `thread` waits at: a task that saved its result waits for nothing (#1090). */
async function openInterruptsOf(
  graph: ExecutionGraph,
  config: RunnableConfig,
  thread: string,
): Promise<readonly OpenInterrupt[]> {
  const at = await atLeafCheckpoint(graph.checkpointer, rootConfigOf(config, thread));
  const snapshot = await asRootRun(() => graph.getState(at));
  const tenantId = runTenantIdOf(config.configurable);
  const finished = await finishedTaskIdsOf(graph.checkpointer, { runId: thread, tenantId });
  return snapshot.tasks.filter((task) => !finished.has(task.id)).flatMap((task) => task.interrupts);
}

/** The child a waiting marker waits for: its graph and what its own thread waits at; `undefined` for a pause. */
async function childOf(graph: ExecutionGraph, config: RunnableConfig, value: unknown) {
  const waiting = waitingForOf(value);
  if (waiting === undefined) return undefined;
  const child = await childGraphOf(graph, waiting);
  if (child === undefined) return undefined;
  return { graph: child, interrupts: await openInterruptsOf(child, config, waiting.thread) };
}

/**
 * Whether anything waits at `interrupts`: a pause, or a waiting marker whose child waits at one, at any depth. A
 * marker of a child that waits at nothing is what a stopped pass left — the child took its answer and was cut short —:
 * nobody answers it again, so its parent goes on by itself.
 */
export async function isWaitingAt(
  graph: ExecutionGraph,
  config: RunnableConfig,
  interrupts: readonly OpenInterrupt[],
): Promise<boolean> {
  for (const { value } of interrupts) {
    const child = await childOf(graph, config, value);
    if (child === undefined || (await isWaitingAt(child.graph, config, child.interrupts)))
      return true;
  }
  return false;
}

/**
 * Whether a child behind one of `interrupts` was cut short, at any depth: it waits at nothing, so no answer moves it, though
 * another branch beside it waits. Below a child on another instance nothing is looked at: its own worker continues what is there.
 */
export async function hasCutShort(
  graph: ExecutionGraph,
  config: RunnableConfig,
  interrupts: readonly OpenInterrupt[],
  isRemoteRead = false,
): Promise<boolean> {
  for (const { value } of interrupts) {
    const child = await childOf(graph, config, value);
    if (child === undefined) continue;
    if (!(await isWaitingAt(child.graph, config, child.interrupts))) return true;
    // Stryker disable next-line OptionalChaining: equivalent: childOf above returned defined, so waitingForOf(value) is defined
    if (waitingForOf(value)?.remote === true && !isRemoteRead) continue;
    if (await hasCutShort(child.graph, config, child.interrupts, isRemoteRead)) return true;
  }
  return false;
}

/**
 * The same of a whole tree at rest, from its root's own checkpoint: children on other instances are looked into too, for no worker
 * moves in a tree that an operator paused.
 */
export async function hasTreeCutShort(
  graph: ExecutionGraph,
  run: { readonly runId: string; readonly tenantId: string },
): Promise<boolean> {
  const config = runConfig(run.runId, run.tenantId);
  return hasCutShort(graph, config, await openInterruptsOf(graph, config, run.runId), true);
}

/** Whether `given`, an answer's pause id, names the pause an interrupt carries: its id, or another of its chain. */
async function namesPause(
  config: RunnableConfig,
  carried: unknown,
  given: string,
  pauses: PausedExecutionRepository | undefined,
): Promise<boolean> {
  if (carried === given) return true;
  if (typeof carried !== "string" || pauses === undefined) return false;
  return isSamePause(pauses, runTenantIdOf(config.configurable), [carried, given]);
}

/** Whether `given`, the answer under an interrupt's id, is for what the interrupt carries. */
async function isFor(
  graph: ExecutionGraph,
  config: RunnableConfig,
  value: unknown,
  given: string,
  pauses: PausedExecutionRepository | undefined,
): Promise<boolean> {
  if (typeof value === "object" && value !== null && "pauseId" in value)
    return namesPause(config, value.pauseId, given, pauses);
  const child = await childOf(graph, config, value);
  // the child waits at nothing: an earlier pass gave it the answer and stopped, so its parent goes on with it
  return (
    child === undefined ||
    !(await isWaitingAt(child.graph, config, child.interrupts)) ||
    answersOpen(child.graph, config, child.interrupts, resumeMapOf(given), pauses)
  );
}

/** Whether `resume` answers one of `interrupts`, the open ones of a thread of `graph`; `pauses`: where a pause's chain is read. */
export async function answersOpen(
  graph: ExecutionGraph,
  config: RunnableConfig,
  interrupts: readonly OpenInterrupt[],
  resume: Readonly<Record<string, string>>,
  pauses?: PausedExecutionRepository,
): Promise<boolean> {
  for (const { id, value } of interrupts) {
    const given = id === undefined ? undefined : resume[id];
    if (given !== undefined && (await isFor(graph, config, value, given, pauses))) return true;
  }
  return false;
}

/** Whether `resume` answers what `thread` waits at now. */
export const answersThread = async (
  graph: ExecutionGraph,
  config: RunnableConfig,
  thread: string,
  resume: Readonly<Record<string, string>>,
  pauses?: PausedExecutionRepository,
): Promise<boolean> =>
  answersOpen(graph, config, await openInterruptsOf(graph, config, thread), resume, pauses);
