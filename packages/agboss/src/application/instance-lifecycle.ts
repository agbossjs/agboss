import type { BuiltApp } from "../app/create-app.js";
import { startComponents } from "../components/container/lifecycle.js";
import type { OwnBuild } from "../app/own-build.js";
import { executionVersions } from "../run/versions.js";

/**
 * `onInit` → `onStart` of every component, then the build's registration (#747, #1465): the stores
 * are ready only now — a PostgreSQL schema is checked or migrated at its connection's `onInit`.
 */
export async function startAll(
  created: unknown[],
  workflows: readonly BuiltApp[],
  ownBuild?: OwnBuild,
): Promise<void> {
  await startComponents(created);
  // the snapshot is saved and the rank taken before the first execution can be started or answered (#1465)
  const configs = Object.fromEntries(
    workflows.map((workflow) => {
      const { configVersion, configHash } = executionVersions(workflow.deps);
      return [workflow.deps.config.name, { version: configVersion, configHash }];
    }),
  );
  const drift = (await ownBuild?.register(configs)) ?? [];
  // #1465: a version another build registered with another hash is told once the stores are up (the build store replaced the config versions)
  for (const workflow of workflows) workflow.deps.warnDrift(drift);
}

/** Closes what the workflows already built opened (a later workflow or a start hook failed). */
export async function releaseAll(built: readonly BuiltApp[]): Promise<void> {
  for (const workflow of built) await workflow.app.close();
}
