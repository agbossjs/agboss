import type { BuiltApp } from "../app/create-app.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import { bindScoring, ReflectionScoring } from "../reflection/scoring.js";
import type { AssembledApplication } from "./assemble.js";
import { previewRetentionOf } from "./history-ttl.js";

/** The parts of a built instance its scoring reads. */
interface ScoringParts {
  readonly processEnv: NodeJS.ProcessEnv;
  readonly infrastructure: Infrastructure;
  readonly workflows: readonly BuiltApp[];
}

/** The instance's `ReflectionScoring` (#1664): a service of a workflow injects it, so it is told its instance once the workflows are built. */
export function boundScoringOf(
  assembled: AssembledApplication,
  { processEnv, infrastructure, workflows }: ScoringParts,
): ReflectionScoring | undefined {
  const scoring = workflows[0]?.deps.container.get(ReflectionScoring);
  if (scoring === undefined) return undefined;
  bindScoring(scoring, {
    ...{ assembled, env: processEnv, store: infrastructure.reflectionRollups },
    clock: businessClockOf(infrastructure),
    workflows: workflows.map((one) => one.deps),
    ...(infrastructure.steerSeal === undefined ? {} : { previewSeal: infrastructure.steerSeal }),
    previewHistoryTtls: previewRetentionOf(assembled),
  });
  return scoring;
}
