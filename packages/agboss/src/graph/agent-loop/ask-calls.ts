import { currentFrame, type Frame } from "../../flow/context/frame.js";
import type { FrameServices } from "../../flow/context/frame-services.js";
import type { A2ACallRecord } from "../../flow/runtime/a2a-calls.js";
import { carryRecords } from "../../flow/runtime/carried-records.js";
import { a2aRecordersOf } from "../../flow/runtime/pause-calls.js";
import { isGraphInterrupt } from "../../langchain-adapter/graph.js";

/**
 * The calls a pause of the ask keeps beside its own (#1609): those of an earlier ask of the step (for a missing input), which
 * takes them back under its own key. What else the step's code called nobody would take back: it is not kept.
 */
const earlierAsksOf = (frame: Frame | undefined) => (): readonly A2ACallRecord[] =>
  (frame?.services.a2aCallsMade?.() ?? []).filter(
    ({ step }) => step.idempotencyKey !== frame?.step.idempotencyKey,
  );

/**
 * What an A2A call claims and where it is recorded when the code that asks about a tool call makes it (#1609): the budget
 * the step has left — never the tool's own mesh services, whose timeout and remote execution are the tool's — and `made`,
 * which a pause keeps with its interrupt.
 */
export function remoteCallServicesOf(made: A2ACallRecord[]): FrameServices {
  const frame = currentFrame();
  const { remainingBudget, remainingTokens } = frame?.services ?? {};
  return {
    ...(remainingBudget === undefined ? {} : { remainingBudget }),
    ...(remainingTokens === undefined ? {} : { remainingTokens }),
    ...a2aRecordersOf(made, earlierAsksOf(frame)),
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
