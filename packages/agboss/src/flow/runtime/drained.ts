import { GraphDrained, isGraphDrained } from "../../langchain-adapter/graph.js";

/**
 * An operator's `AfterStep` pause or stop met by one branch of a launch while others work (#1341b, #1341c). LangGraph aborts
 * the parallel tasks of a task that threw, and what they did is lost: the unpaused tree would run their steps again. Of
 * one that says the graph is drained it lets the others end, keeps what they wrote and only then ends the run.
 */

/** `error` as LangGraph's drain, its cause: what a branch throws. */
export function drainedBy(error: Error): Error {
  const drained = new GraphDrained(error.message);
  drained.cause = error;
  return drained;
}

/** What drained the graph a run of it threw `error` from; any other error as it is. */
export const undrained = (error: unknown): unknown =>
  error instanceof Error && isGraphDrained(error) && error.cause !== undefined
    ? error.cause
    : error;
