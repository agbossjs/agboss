import type { ProfileSelection } from "../config/profile-names.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { ForkError } from "../core/error-families/fork-errors.js";
import type { BuiltApp } from "./create-app.js";
import type { ForkSources } from "./fork.js";

/** Resolves the workflow set under `overrides.profile`, or the host's own when none is asked (#1621). */
export async function profileTargetOf(
  sources: ForkSources,
  workflow: BuiltApp,
  executionId: string,
  profile: ProfileSelection | undefined,
): Promise<{
  readonly targetWorkflow: BuiltApp;
  readonly targetWorkflows: readonly BuiltApp[];
  readonly close: () => Promise<void>;
}> {
  if (profile === undefined)
    return {
      targetWorkflow: workflow,
      targetWorkflows: sources.workflows,
      close: () => Promise.resolve(),
    };
  if (sources.withProfile === undefined)
    throw new ConfigError.Option({
      message: "overrides.profile is not supported on this instance",
    });
  const profiled = await sources.withProfile(profile);
  const targetWorkflow = profiled.workflows.find(
    (one) => one.deps.config.name === workflow.deps.config.name,
  );
  if (targetWorkflow !== undefined)
    return { targetWorkflow, targetWorkflows: profiled.workflows, close: profiled.close };
  await profiled.close();
  throw new ForkError.SourceNotFound({ executionId });
}
