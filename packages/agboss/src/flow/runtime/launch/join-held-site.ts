import { extractRunContext } from "../../../core/run-context.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { mergeCompensations, type FailedJoinUndo } from "../../compensation.js";
import type { StepErrorSite } from "../compensation/step-error-undo.js";
import type { ExecutionStateType } from "../state.js";
import { stepFrameAt } from "../step-frame.js";
import type { JoinDeps } from "./join-node.js";
import type { LaunchTicket } from "./records.js";

/** Where a failed join undoes the held entries: the launching step's frame, the state as its undo left it. */
export function heldSiteOf(
  failed: {
    readonly state: ExecutionStateType;
    readonly config: RunnableConfig | undefined;
    readonly ticket: LaunchTicket;
    readonly deps: JoinDeps;
    readonly joinUndo: FailedJoinUndo;
  },
  cause: Error,
): StepErrorSite {
  const { state, config, ticket, deps } = failed;
  const node = deps.graph.nodes.get(ticket.launcher);
  if (node === undefined) throw new TypeError(`${ticket.launcher} is not a node of the graph`);
  const frame = stepFrameAt({ node, visitNumber: ticket.visitNumber }, state, config, deps);
  const undone = failed.joinUndo.compensations ?? [];
  const compensations = mergeCompensations(state.compensations, undone);
  const { clock } = extractRunContext(config, state.runId);
  return { state: { ...state, compensations }, frame, deps, clock, cause };
}
