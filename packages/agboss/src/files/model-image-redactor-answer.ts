import { StepError } from "../core/error-families/step-errors.js";
import { recordUsage, type UsageRecord } from "../finops/usage.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ModelBinding } from "../llm/registry.js";
import { regionsOf, RegionsAnswerError, type Region } from "./redaction-regions.js";

/** The log code of a region the model named with a target it was not asked for (#1301). */
export const UNKNOWN_TARGET_CODE = "files.redactor-unknown-target";

/** An answer that is not used: the reason is structural, the answer itself is neither in the message nor in the cause. */
const unusable = (agent: string, said: string) =>
  new StepError.FileMaskingFailed({
    agent,
    reason: `the redaction model's answer is not usable: ${said}`,
  });

/** What the answered call spent, whatever its answer says; a spend that cannot be told fails the redaction. */
export function answeredSpend(
  response: Awaited<ReturnType<ModelBinding["model"]["invoke"]>>,
  agent: string,
  binding: ModelBinding,
): UsageRecord {
  try {
    return recordUsage("files:redactor", binding.settings, response);
  } catch {
    throw unusable(agent, "unreadable");
  }
}

/** The regions of the model's answer, strictly checked. Its spend is counted before it is read here. */
export function answeredRegions(
  answer: string,
  of: {
    readonly agent: string;
    readonly known: ReadonlySet<string>;
    readonly maxRegions: number;
    readonly log: FrameworkLog;
  },
): readonly Region[] {
  const { agent, known, maxRegions, log } = of;
  try {
    return regionsOf(answer, known, maxRegions, (count) => {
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
