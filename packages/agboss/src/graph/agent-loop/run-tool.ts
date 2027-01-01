import { SimulationError } from "../../core/error-families/simulation-errors.js";
import { holdErrorOf } from "../../app/hold-reason.js";
import { handedOverOf, recordedHandOver } from "../../app/handed-over.js";
import { HandOverSite } from "../../infrastructure/execution-audit-log.repository.js";
import type { AnyTool, ToolInvocationContext, ToolOutput } from "../../tools/index.js";
import { isKnowledgeFailure } from "../nodes/knowledge.js";

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * A failure the model is not asked about: a search that must fail the step (a reranking, #703; an index with no
 * documents), and a dry run that refuses (#1620, #1621), which pays for no further answer.
 */
const endsTheStep = (error: unknown): boolean =>
  isKnowledgeFailure(error) || error instanceof SimulationError;

/** Whether a tool's code met LangGraph's interrupt: the pause's, never the tool's error. */
const isInterrupt = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "name" in error && error.name === "GraphInterrupt";

/** Tool failures are recoverable: whatever went wrong, the model reads it as `Tool error: …`. */
export async function runTool(
  tool: AnyTool,
  args: unknown,
  context: ToolInvocationContext,
): Promise<ToolOutput<unknown>> {
  try {
    const output = await tool.invoke(args, context);
    // a search that must fail the step (#703) is no tool error the model reads
    if (output.kind === "error" && isKnowledgeFailure(output.cause)) throw output.cause;
    return output;
  } catch (error) {
    if (endsTheStep(error) || isInterrupt(error)) throw error;
    // a hand-over (#471: a fenced write too) ends the loop before onToolEnd and the tally
    const handedOver = handedOverOf(error, context.signal);
    if (handedOver !== undefined) throw recordedHandOver(handedOver, HandOverSite.Tool);
    // a hold (#1763) ends the loop too: the model never works around it
    if (holdErrorOf(error) !== undefined) throw error;
    return { kind: "error", message: errorMessage(error), cause: error };
  }
}
