import { currentFrame } from "../flow/context/frame.js";
import type { UsageRecord } from "./usage.js";

/** The records go to the current execution's frame (accounted like a tool's reported cost). */
export const reportToFrame = (records: readonly UsageRecord[]): void => {
  const report = currentFrame()?.services.reportUsage;
  records.forEach((record) => report?.(record));
};

/**
 * `work` that goes on after calls already paid for: when it throws, what they spent (`records`, asked then) goes to
 * the step, so it is never lost with a result that did not come (review 0.1.4). On success nothing is reported: the
 * caller's result carries the records — into its loop's checkpointed state, where a pause keeps them (#899).
 */
export async function keepingSpend<T>(
  records: () => readonly UsageRecord[],
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    reportToFrame(records());
    throw error;
  }
}
