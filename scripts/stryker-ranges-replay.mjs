// The shard of the eval replay cache (#863): what stands for a recorded run or a judge's verdict. A hit that should have
// been a miss — an entry of another key, a stale manifest, a poisoned payload, a stochastic sample reused across the runs
// 1..k, a cache read where the trigger forbids it — is a model call that was skipped and a result nobody measured: no
// mutant lives. The core's part only; the CLI's store and policy are reviewed in packages/agboss-cli/tests/docs.

/**
 * The `replay` shard (#863): the manifest of a replay and its reasons, the entry and its fail-closed lookup, the session that
 * decides replayed or live, and the run and the judge verdict through it. The builders of a node's and a judge's manifest
 * from the project (`world*.ts`) are reviewed in `tests/docs/non-sharded-src.ts`.
 */
export function replayShard() {
  return {
    configFile: "vitest.mutation-replay.config.ts",
    mutate: ["src/eval/replay/*.ts", "!src/eval/replay/world*.ts"],
  };
}
