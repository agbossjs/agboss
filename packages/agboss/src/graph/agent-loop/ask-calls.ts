import { currentFrame } from "../../flow/context/frame.js";
import type { FrameServices } from "../../flow/context/frame-services.js";
import type { A2ACallRecord } from "../../flow/runtime/a2a-calls.js";
import { carryRecords } from "../../flow/runtime/carried-records.js";
import { a2aRecordersOf } from "../../flow/runtime/pause-calls.js";
import { isGraphInterrupt } from "../../langchain-adapter/graph.js";

/**
 * What an A2A call claims and where it is recorded when the code that asks about a tool call makes it (#1609): the budget
 * the step has left — never the tool's own mesh services, whose timeout and remote execution are the tool's — and `made`,
 * which a pause keeps after what the step itself recorded.
 */
export function remoteCallServicesOf(made: A2ACallRecord[]): FrameServices {
  const { remainingBudget, remainingTokens, a2aCallsMade } = currentFrame()?.services ?? {};
  return {
    ...(remainingBudget === undefined ? {} : { remainingBudget }),
    ...(remainingTokens === undefined ? {} : { remainingTokens }),
    ...a2aRecordersOf(made, a2aCallsMade),
  };
}

/** An ask that fails writes no state: the calls it made go with its failure (a pause keeps them with its interrupt). */
export async function keepingCalls<T>(
  a2aCalls: readonly A2ACallRecord[],
  ask: () => Promise<T>,
): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (a2aCalls.length > 0 && !isGraphInterrupt(error)) carryRecords(error, { a2aCalls });
    throw error;
  }
}
