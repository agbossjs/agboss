import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { hours, usd } from "../../units/index.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { record, WORKFLOW } from "./execution-record-idle-sweep.cases.js";

/**
 * The identity each root execution rests under (#1465, ADR-0043): the build that started it and the one that took it
 * last, which only a build of the same or a higher rank may change; the resting roots no live build can continue, the
 * executions counted under each snapshot, and the sweep of the snapshots nothing names.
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

/** A root of the desk workflow in `status`, on a thread of its own: its record's id. */
async function rootOf(
  records: ExecutionRecordRepository,
  runId: string,
  status: ExecutionRecordStatus,
): Promise<string> {
  const thread = await records.createThread({ workflow: WORKFLOW, tenantId: "default" });
  return (await records.append(record(thread, runId, status))).id;
}

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "an execution names its starting build and its latest one; only the same or a higher rank takes it",
    run: async ({ first, second }) => {
      const old = ref("build-1", "snap-a", 1);
      const next = ref("build-2", "snap-b", 2);
      const stamp = (build: typeof old, extra: object = {}) => ({
        tenantId: "default",
        rootExecutionId: "run-1",
        application: APP,
        build,
        ...extra,
      });

      expect(await first.builds.executionBuild("default", "run-1")).toBeUndefined();
      expect(await first.builds.stampExecution(stamp(old, { unattestedReason: "dev" }))).toEqual({
        isStamped: true,
        latest: old,
      });
      expect(await second.builds.stampExecution(stamp(next))).toEqual({
        isStamped: true,
        latest: next,
      });
      // an older build never moves it back
      expect(await first.builds.stampExecution(stamp(old))).toEqual({
        isStamped: false,
        latest: next,
      });
      expect(await second.builds.stampExecution(stamp(next))).toEqual({
        isStamped: true,
        latest: next,
      });

      expect(await first.builds.executionBuild("default", "run-1")).toEqual({
        application: APP,
        started: old,
        latest: next,
        unattestedReason: "dev",
      });
      expect(await first.builds.executionBuild("other-tenant", "run-1")).toBeUndefined();
    },
  },
  {
    name: "forgetExecutionBuilds removes the build identity of the trees named, and of no other (#1661)",
    run: async ({ first, second }) => {
      const build = ref("build-1", "snap-a", 1);
      for (const rootExecutionId of ["run-1", "run-2"])
        await first.builds.stampExecution({
          tenantId: "default",
          rootExecutionId,
          application: APP,
          build,
        });

      const removed = await second.builds.forgetExecutionBuilds([
        { tenantId: "default", rootExecutionId: "run-1" },
        { tenantId: "other-tenant", rootExecutionId: "run-2" },
        { tenantId: "default", rootExecutionId: "never-stamped" },
      ]);

      expect(removed).toBe(1);
      expect(await first.builds.executionBuild("default", "run-1")).toBeUndefined();
      expect((await first.builds.executionBuild("default", "run-2"))?.latest).toEqual(build);
      expect(await second.builds.forgetExecutionBuilds([])).toBe(0);
    },
  },
  {
    name: "the resting roots on a snapshot no build alive has, or above the highest live rank, are listed page by page; ended ones are not",
    run: async ({ first, second }) => {
      await rootOf(first, "run-a", ExecutionRecordStatus.Paused);
      await rootOf(first, "run-b", ExecutionRecordStatus.Paused);
      await rootOf(first, "run-c", ExecutionRecordStatus.Paused);
      await rootOf(first, "run-d", ExecutionRecordStatus.Answered);
      const stamp = (rootExecutionId: string, build: ReturnType<typeof ref>) =>
        first.builds.stampExecution({
          tenantId: "default",
          rootExecutionId,
          application: APP,
          build,
        });
      await stamp("run-a", ref("build-1", "snap-a", 1));
      await stamp("run-b", ref("build-2", "snap-b", 2));
      await stamp("run-c", ref("build-3", "snap-b", 3));
      await stamp("run-d", ref("build-1", "snap-a", 1));

      const query = {
        application: APP,
        liveSnapshotHashes: ["snap-b", "snap-nobody"],
        highestLiveSequence: 2,
        limit: 1,
      };
      const page = await second.builds.strandedRoots(query);
      const next = await second.builds.strandedRoots({ ...query, after: page.next });

      expect(page.items.map((one) => one.rootExecutionId)).toEqual(["run-a"]);
      expect(next.items.map((one) => one.rootExecutionId)).toEqual(["run-c"]);
      expect(next.next).toBeUndefined();
      expect(page.items[0]?.latest).toEqual(ref("build-1", "snap-a", 1));
      expect(
        (await second.builds.strandedRoots({ ...query, liveSnapshotHashes: [], limit: 10 })).items,
      ).toHaveLength(3);
    },
  },
  {
    name: "the executions resting under each snapshot are counted by status",
    run: async ({ first }) => {
      await rootOf(first, "run-a", ExecutionRecordStatus.Paused);
      await rootOf(first, "run-b", ExecutionRecordStatus.Paused);
      await rootOf(first, "run-c", ExecutionRecordStatus.Running);
      await rootOf(first, "run-d", ExecutionRecordStatus.Answered);
      for (const [run, snapshot] of [
        ["run-a", "snap-a"],
        ["run-b", "snap-a"],
        ["run-c", "snap-b"],
        ["run-d", "snap-b"],
      ] as const)
        await first.builds.stampExecution({
          tenantId: "default",
          rootExecutionId: run,
          application: APP,
          build: ref("build-x", snapshot, 1),
        });

      expect(await first.builds.restingCounts(APP)).toEqual([
        { snapshotHash: "snap-a", status: "paused", count: 2 },
        { snapshotHash: "snap-b", status: "running", count: 1 },
      ]);
    },
  },
  {
    name: "a snapshot is swept only when no instance alive and no resting execution names it",
    run: async ({ clock, first, second }) => {
      await first.builds.registerBuild(registration("build-1", "snap-a"));
      await first.builds.registerBuild(registration("build-2", "snap-b"));
      await first.builds.registerBuild(registration("build-3", "snap-c"));
      const turnId = await rootOf(first, "run-a", ExecutionRecordStatus.Paused);
      await first.builds.stampExecution({
        tenantId: "default",
        rootExecutionId: "run-a",
        application: APP,
        build: ref("build-1", "snap-a", 1),
      });
      await first.builds.heartbeatBuild({
        application: APP,
        instanceId: "pod-1",
        buildId: "build-2",
        snapshotHash: "snap-b",
        at: clock.now().getTime(),
      });

      const removed = await second.builds.sweepSnapshots(APP, clock.now().getTime());

      expect(removed).toBe(1);
      expect((await first.builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual([
        "snap-a",
        "snap-b",
      ]);
      // the execution ended and the instance stopped beating: nothing names them now
      await first.complete(turnId, {
        replyWith: "Done.",
        status: ExecutionRecordStatus.Answered,
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
      });
      await clock.advance(hours(1));
      expect(await second.builds.sweepSnapshots(APP, clock.now().getTime())).toBe(2);
      expect(await first.builds.listSnapshots(APP)).toEqual([]);
      expect(await second.builds.sweepSnapshots(APP, clock.now().getTime())).toBe(0);
    },
  },
];

export const executionRecordBuildStampCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "the identity of the build an execution rests under",
  cases: CASES,
});
