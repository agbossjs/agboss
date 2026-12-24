import { StepError } from "../core/error-families/step-errors.js";
import { answeredUsageOf } from "../finops/charged-call.js";
import type { UsageRecord } from "../finops/usage.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ModelBinding } from "../llm/registry.js";
import { unfinishedReasonOf } from "../models/finish-reason.js";
import { regionsOf, RegionsAnswerError, type Region } from "./redaction-regions.js";

/** The log code of a region the model named with a target it was not asked for (#1301). */
export const UNKNOWN_TARGET_CODE = "files.redactor-unknown-target";

/** An answer that is not used: the reason is structural, the answer itself is neither in the message nor in the cause. */
const unusable = (agent: string, said: string) =>
  new StepError.FileMaskingFailed({
    agent,
    reason: `the redaction model's answer is not usable: ${said}`,
  });

/** The redaction model's answer to one look. */
type Answer = Awaited<ReturnType<ModelBinding["model"]["invoke"]>>;

/**
 * Counts what the answered call spent, whatever its answer says; a spend that cannot be priced is counted by
 * its tokens and fails the redaction.
 */
export function countAnswered(
  response: Answer,
  agent: string,
  spec: Parameters<typeof answeredUsageOf>[0],
): void {
  let usage: UsageRecord;
  try {
    usage = answeredUsageOf(spec, response);
  } catch {
    throw unusable(agent, "unreadable");
  }
  spec.sink([usage]);
}

/**
 * The regions of the model's answer, strictly checked, of a call the model finished: a filtered or cut answer
 * is none, though its list may be read. Its spend is counted before it is read here.
 */
export function answeredRegions(
  answer: Answer,
  of: {
    readonly agent: string;
    readonly known: ReadonlySet<string>;
    readonly maxRegions: number;
    readonly log: FrameworkLog;
  },
): readonly Region[] {
  const { agent, known, maxRegions, log } = of;
  const unfinished = unfinishedReasonOf(answer);
  if (unfinished !== undefined) throw unusable(agent, `the answer was not finished: ${unfinished}`);
  try {
    return regionsOf(answer.text, known, maxRegions, (count) => {
      // painted all the same; the model's own words are never in the line
      log.warn(
        UNKNOWN_TARGET_CODE,
        `${agent}: the redaction model named ${String(count)} region(s) with a target it was not asked for — painted all the same`,
      );
    });
  } catch (error) {
    throw unusable(agent, error instanceof RegionsAnswerError ? error.message : "unreadable");
  }
}
