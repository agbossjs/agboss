import { expect } from "vitest";
import { type ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import { hours } from "../../units/index.js";
import { executionRecordBuildProfileCases } from "./execution-record-build-profiles.cases.js";
import type { ContractCase, ContractGroup } from "./define.js";

/**
 * The build store's registrations seen from outside (#1465 part 2, ADR-0043): the builds are listed with when they first
 * registered, and a registration says which workflow versions another build of the application registered with another
 * config hash — the drift that replaced `agboss_config_versions`.
 */

const APP = "desk-application";

const registration = (buildId: string, snapshotHash: string) => ({
  application: APP,
  buildId,
  snapshotHash,
  snapshotFormatVersion: 2,
  payload: JSON.stringify({ snapshotHash }),
  workflowConfigs: { "desk-workflow": { version: "1.0.0", configHash: `config-of-${buildId}` } },
});

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "the builds are listed with when they first registered, which a registration again and a rollback keep",
    run: async ({ clock, first, second }) => {
      const at = clock.now().getTime();
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await clock.advance(hours(1));
      await second.builds.registerBuild(registration("build-2", "snap-b"));
      await clock.advance(hours(1));
      await second.builds.registerBuild(registration("build-1", "snap-a"));
      await first.builds.activateBuild(APP, "build-1");

      const listed = await second.builds.listBuilds(APP);

      expect(listed.map((one) => [one.buildId, one.registeredAt])).toEqual([
        ["build-2", at + hours(1)],
        ["build-1", at],
      ]);
    },
  },
  {
    name: "a workflow version another build registered with another config hash is a drift: a change without a version bump (#1465)",
    run: async ({ first, second }) => {
      const config = (configHash: string, version = "1.0.0") => ({
        "desk-workflow": { version, configHash },
        "audit-workflow": { version: "1.0.0", configHash: "audit-same" },
      });
      const one = await first.builds.registerBuild({
        ...registration("build-1", "snap-a"),
        workflowConfigs: config("hash-1"),
      });
      const edited = await second.builds.registerBuild({
        ...registration("build-2", "snap-a"),
        workflowConfigs: config("hash-2"),
      });
      const bumped = await second.builds.registerBuild({
        ...registration("build-3", "snap-a"),
        workflowConfigs: config("hash-3", "1.1.0"),
      });
      // the build that was there first is told too, once another changed the version under it, when it registers again
      const again = await first.builds.registerBuild({
        ...registration("build-1", "snap-a"),
        workflowConfigs: config("hash-1"),
      });

      expect(one.drift).toEqual([]);
      expect(edited.drift).toEqual([
        { workflow: "desk-workflow", version: "1.0.0", configHash: "hash-2" },
      ]);
      // a new version of the workflow is no drift: nobody registered 1.1.0 before
      expect(bumped.drift).toEqual([]);
      expect(again.drift).toEqual([
        { workflow: "desk-workflow", version: "1.0.0", configHash: "hash-1" },
      ]);
    },
  },
  {
    name: "the same build registered again, and another application's builds, are no drift (#1465)",
    run: async ({ first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));

      const again = await second.builds.registerBuild(registration("build-1", "snap-a"));
      const other = await second.builds.registerBuild({
        ...registration("build-9", "snap-x"),
        application: "other-application",
        workflowConfigs: { "desk-workflow": { version: "1.0.0", configHash: "something-else" } },
      });

      expect(again.drift).toEqual([]);
      expect(other.drift).toEqual([]);
    },
  },
];

export const executionRecordBuildDriftCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the build store's registrations",
  cases: [...CASES, ...executionRecordBuildProfileCases().cases],
});
