import { storedStartLine } from "../pii/final-output-mask.js";
import type { AgentExecutionDeps } from "./types.js";

/**
 * The start line a Turn keeps (#1661): the only reader of `Turn.task` is a memory's `toTurns`, so a workflow with
 * no `@Memory` (and no reader that has one) writes a short descriptor instead of its whole start DTO — a megabyte of
 * candles per tick would otherwise be copied into the record of every run. The start input stays in the
 * execution's own output and, where a history is kept, in its `ExecutionHistoryRecord`.
 */
export const statelessStartLine = (start: string): string => `start ${start} [stateless]`;

/** Whether no reader of the workflow keeps the thread's earlier turns: its memories are known, and there are none. */
export const isStatelessWorkflow = <TName extends string>(
  deps: AgentExecutionDeps<TName>,
): boolean => deps.memories !== undefined && deps.memories.memories.length === 0;

/** The `Turn.task` of a run: the descriptor of a stateless workflow, else the masked start line. */
export async function turnTaskOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  start: string,
  input: unknown,
): Promise<string> {
  return isStatelessWorkflow(deps)
    ? statelessStartLine(start)
    : storedStartLine(deps, start, input);
}
