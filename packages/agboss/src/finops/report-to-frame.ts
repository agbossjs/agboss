import { currentFrame } from "../flow/context/frame.js";
import type { UsageRecord } from "./usage.js";

/** The records go to the current execution's frame (accounted like a tool's reported cost). */
export const reportToFrame = (records: readonly UsageRecord[]): void => {
  const report = currentFrame()?.services.reportUsage;
  records.forEach((record) => report?.(record));
};

/** `reportToFrame` of records whose callers are final (#1609): the step keeps their names. */
const reportNamedToFrame = (records: readonly UsageRecord[]): void => {
  const services = currentFrame()?.services;
  const report = services?.reportNamedUsage ?? services?.reportUsage;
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
  report = reportToFrame,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    report(records());
    throw error;
  }
}

/** `keepingSpend` of a tool call's spend, named already (`tool:<name>`, #1609): it goes to the step under that name. */
export const keepingNamedSpend = <T>(
  records: () => readonly UsageRecord[],
  work: () => Promise<T>,
): Promise<T> => keepingSpend(records, work, reportNamedToFrame);
