import { expect } from "vitest";
import { type ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";

/**
 * The profiles the workers of a build cannot run (#1665, ADR-0048), as each says with its beat: whether anybody can run an experiment's
 * variant is decided by it, so a worker that said nothing, or does not say it any more, is never counted.
 */

const APP = "desk-application";

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "how many live workers of each build cannot run a profile is counted by profile, canaries apart, as each beat last",
    run: async ({ clock, first, second }) => {
      const at = clock.now().getTime();
      for (const buildId of ["build-1", "build-2"])
        await first.builds.registerBuild({
          application: APP,
          buildId,
          snapshotHash: `snap-of-${buildId}`,
          snapshotFormatVersion: 2,
          payload: "{}",
          workflowConfigs: {},
        });
      const beat = (instanceId: string, buildId: string, more: object = {}) =>
        first.builds.heartbeatBuild({
          ...{ application: APP, instanceId, buildId, snapshotHash: `snap-of-${buildId}`, at },
          ...more,
        });
      const said = async () =>
        (await second.builds.liveBuilds(APP, at)).map((one) => [
          one.buildId,
          one.instances,
          one.unavailableProfiles ?? [],
        ]);

      await beat("pod-1", "build-1", { unavailableProfiles: ["terse", "economy"] });
      await beat("pod-2", "build-1", { unavailableProfiles: ["economy"], isCanary: true });
      await beat("pod-3", "build-1");
      await beat("pod-4", "build-2", { unavailableProfiles: [] });
      // neither is a live worker: what they cannot run says nothing
      await beat("api-pod", "build-2", { unavailableProfiles: ["economy"], isWorker: false });
      await beat("dead-pod", "build-2", { unavailableProfiles: ["economy"], at: at - 1 });
      expect(await said()).toEqual([
        [
          "build-1",
          3,
          [
            { profile: "economy", instances: 2, canaryInstances: 1 },
            { profile: "terse", instances: 1, canaryInstances: 0 },
          ],
        ],
        ["build-2", 1, []],
      ]);

      // it can again: a beat that does not name it takes it back
      await beat("pod-1", "build-1", { unavailableProfiles: ["terse"] });
      await beat("pod-2", "build-1", { isCanary: true });
      expect((await said())[0]).toEqual([
        "build-1",
        3,
        [{ profile: "terse", instances: 1, canaryInstances: 0 }],
      ]);
    },
  },
];

export const executionRecordBuildProfileCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the profiles a build's workers cannot run",
  cases: CASES,
});
