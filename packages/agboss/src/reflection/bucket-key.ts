import type { ReflectionBucketKey } from "../infrastructure/reflection-rollup-types.js";
import { nameOf } from "./names.js";
import type { EndedRunFacts, ReflectionSettings } from "./run-facts.js";

/** What of a run its counters are keyed by. */
export type RunSlice = Pick<
  EndedRunFacts,
  "tenantId" | "workflow" | "buildId" | "profile" | "experimentId" | "variantId" | "isShadowDryRun"
>;

/** The bucket a run's counters at `at` go to (#1664), or why none may be keyed by its names. */
export function bucketKeyOf(
  run: RunSlice,
  at: Date,
  settings: ReflectionSettings,
): ReflectionBucketKey | { readonly refused: string } {
  if ([run.workflow, run.buildId, run.profile].some((name) => nameOf(name) === undefined))
    return { refused: "the workflow, build or profile is a name no rollup may key by" };
  const { experimentId = "", variantId = "" } = run;
  if ([experimentId, variantId].some((id) => id !== "" && nameOf(id) === undefined))
    return { refused: "the experiment or variant is a name no rollup may key by" };
  const width = settings.bucketWidthMs;
  return {
    tenantId: run.tenantId,
    bucketStartMs: Math.floor(at.getTime() / width) * width,
    bucketWidthMs: width,
    workflow: run.workflow,
    buildId: run.buildId,
    profile: run.profile,
    experimentId,
    variantId,
    isShadowDryRun: run.isShadowDryRun,
  };
}
