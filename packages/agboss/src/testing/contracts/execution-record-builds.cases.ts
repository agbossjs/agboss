import { expect } from "vitest";
import { type ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import { hours } from "../../units/index.js";
import type { ContractCase, ContractGroup } from "./define.js";

/**
 * The build store of the records (#1465, ADR-0043): a build saves its resume snapshot once under its hash and takes a
 * monotonic rank per `buildId`; a rollback's `activate` moves a rank above every other; an instance's beat names the
 * build alive; an execution record names the build that started it and the build that took it last, which only a build
 * of the same or a higher rank may change; the snapshots nothing names are swept. Two instances of the application
 * share the store, so each case reads on one what the other wrote.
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

const ref = (buildId: string, snapshotHash: string, buildSequence: number) => ({
  buildId,
  snapshotHash,
  buildSequence,
});

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "a build takes the next rank, and registered again keeps it (a prompt edit that keeps the snapshot still ranks higher)",
    run: async ({ first, second }) => {
      const one = await first.builds.registerBuild(registration("build-1", "snap-a"));
      const edited = await second.builds.registerBuild(registration("build-2", "snap-a"));
      const again = await second.builds.registerBuild(registration("build-1", "snap-a"));

      expect(one).toMatchObject({ buildSequence: 1, isNew: true });
      expect(edited).toMatchObject({ buildSequence: 2, snapshotHash: "snap-a", isNew: true });
      expect(again).toMatchObject({ buildSequence: 1, isNew: false });
      expect(await first.builds.buildSequenceOf(APP, "build-2")).toBe(2);
      expect(await first.builds.buildSequenceOf(APP, "build-3")).toBeUndefined();
    },
  },
  {
    name: "the rank is per application: another application's builds do not move it",
    run: async ({ first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));

      const other = await second.builds.registerBuild({
        ...registration("build-1", "snap-x"),
        application: "other-application",
      });

      expect(other.buildSequence).toBe(1);
      expect(await first.builds.findSnapshot("other-application", "snap-a")).toBeUndefined();
    },
  },
  {
    name: "a snapshot is kept once under its hash, whichever builds name it",
    run: async ({ first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await second.builds.registerBuild(registration("build-2", "snap-a"));
      await second.builds.registerBuild(registration("build-3", "snap-b"));

      expect((await first.builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual([
        "snap-a",
        "snap-b",
      ]);
      expect(await second.builds.findSnapshot(APP, "snap-a")).toEqual({
        snapshotHash: "snap-a",
        snapshotFormatVersion: 2,
        payload: JSON.stringify({ snapshotHash: "snap-a" }),
      });
    },
  },
  {
    name: "a rollback's activate moves the rank above every other, and a build never registered is none",
    run: async ({ first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await first.builds.registerBuild(registration("build-2", "snap-b"));

      const activated = await second.builds.activateBuild(APP, "build-1");

      expect(activated).toEqual(ref("build-1", "snap-a", 3));
      expect(await first.builds.buildSequenceOf(APP, "build-1")).toBe(3);
      expect(await first.builds.buildSequenceOf(APP, "build-2")).toBe(2);
      expect(await second.builds.activateBuild(APP, "build-9")).toBeUndefined();
    },
  },
  {
    name: "the builds of an application are listed by rank, a rollback's activate moved to the top, another application's builds left out",
    run: async ({ first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await first.builds.registerBuild(registration("build-2", "snap-b"));
      await second.builds.registerBuild({
        ...registration("build-x", "snap-x"),
        application: "other-application",
      });
      expect(await second.builds.listBuilds(APP)).toMatchObject([
        ref("build-1", "snap-a", 1),
        ref("build-2", "snap-b", 2),
      ]);
      expect(await second.builds.listBuilds("none-application")).toEqual([]);

      await second.builds.activateBuild(APP, "build-1");

      expect(await first.builds.listBuilds(APP)).toMatchObject([
        ref("build-2", "snap-b", 2),
        ref("build-1", "snap-a", 3),
      ]);
    },
  },
  {
    name: "a beat names the build alive and returns its rank now; a rollback shows in the next beat",
    run: async ({ clock, first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await first.builds.registerBuild(registration("build-2", "snap-b"));
      const beat = (instanceId: string, buildId: string, snapshotHash: string) => ({
        application: APP,
        instanceId,
        buildId,
        snapshotHash,
        at: clock.now().getTime(),
      });

      expect(await first.builds.heartbeatBuild(beat("pod-1", "build-1", "snap-a"))).toBe(1);
      await second.builds.heartbeatBuild(beat("pod-2", "build-1", "snap-a"));
      await second.builds.heartbeatBuild(beat("pod-3", "build-2", "snap-b"));
      await second.builds.activateBuild(APP, "build-1");

      expect(await first.builds.heartbeatBuild(beat("pod-1", "build-1", "snap-a"))).toBe(3);
      expect(await first.builds.liveBuilds(APP, clock.now().getTime())).toEqual([
        { ...ref("build-2", "snap-b", 2), instances: 1, canaryInstances: 0 },
        { ...ref("build-1", "snap-a", 3), instances: 2, canaryInstances: 0 },
      ]);
    },
  },
  {
    name: "an instance that is no worker (an Api one, #1614) beats but is not counted alive; one that says nothing is a worker",
    run: async ({ clock, first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      const beat = (instanceId: string, isWorker?: boolean) => ({
        application: APP,
        instanceId,
        buildId: "build-1",
        snapshotHash: "snap-a",
        at: clock.now().getTime(),
        ...(isWorker === undefined ? {} : { isWorker }),
      });
      await first.builds.heartbeatBuild(beat("api-pod", false));
      expect(await first.builds.liveBuilds(APP, clock.now().getTime())).toEqual([]);

      await second.builds.heartbeatBuild(beat("quiet-pod"));
      await second.builds.heartbeatBuild(beat("worker-pod", true));

      expect(await first.builds.liveBuilds(APP, clock.now().getTime())).toEqual([
        { ...ref("build-1", "snap-a", 1), instances: 2, canaryInstances: 0 },
      ]);
    },
  },
  {
    name: "a canary (#1665) is counted among its build's workers and as one of its canaries, until it beats without the mark",
    run: async ({ clock, first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await second.builds.registerBuild(registration("build-2", "snap-b"));
      const at = clock.now().getTime();
      const alive = async () =>
        (await second.builds.liveBuilds(APP, at)).map((one) => [
          one.instances,
          one.canaryInstances,
        ]);
      const primary = (instanceId: string) => ({
        ...{ application: APP, instanceId, buildId: "build-2", snapshotHash: "snap-b", at },
      });
      const canary = (instanceId: string) => ({ ...primary(instanceId), isCanary: true });
      const older = { buildId: "build-1", snapshotHash: "snap-a", isCanary: false };
      await first.builds.heartbeatBuild({ ...primary("old-pod"), ...older });
      await first.builds.heartbeatBuild(canary("pod-1"));
      // an Api canary is no worker, and one that beat before the window is dead: neither is counted
      await first.builds.heartbeatBuild({ ...canary("api-pod"), isWorker: false });
      await first.builds.heartbeatBuild({ ...canary("dead-pod"), at: at - 1 });
      expect(await alive()).toEqual([
        [1, 0],
        [1, 1],
      ]);

      await first.builds.heartbeatBuild(primary("pod-2"));
      expect((await alive())[1]).toEqual([2, 1]);
      await second.builds.heartbeatBuild(primary("pod-1"));
      expect((await alive())[1]).toEqual([2, 0]);
    },
  },
  {
    name: "a build that did not beat within the window is not alive, and another application's instance is never counted",
    run: async ({ clock, first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await first.builds.heartbeatBuild({
        application: APP,
        instanceId: "pod-1",
        buildId: "build-1",
        snapshotHash: "snap-a",
        at: clock.now().getTime(),
      });
      await second.builds.registerBuild({
        ...registration("build-1", "snap-a"),
        application: "other-application",
      });
      await second.builds.heartbeatBuild({
        application: "other-application",
        instanceId: "pod-1",
        buildId: "build-1",
        snapshotHash: "snap-a",
        at: clock.now().getTime(),
      });
      await clock.advance(hours(1));

      expect(await first.builds.liveBuilds(APP, clock.now().getTime())).toEqual([]);
      expect(await first.builds.liveBuilds(APP, clock.now().getTime() - hours(2))).toHaveLength(1);
    },
  },
];

export const executionRecordBuildCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the build store",
  cases: CASES,
});
