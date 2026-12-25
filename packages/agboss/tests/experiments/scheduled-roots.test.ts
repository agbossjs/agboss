/** #1665 (ADR-0048, 14): the roots of a schedule take part in no experiment — no variant's profile or build gets one, and none is mirrored. */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
} from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { hours, minutes } from "../../src/units/index.js";
import { pass, resetRuns, SlotStart } from "../schedules/fixtures/firing.application.js";
import { ScheduledVariantApplication } from "./fixtures/variant-app/scheduled.application.js";

beforeEach(resetRuns);

const test = testWith(ScheduledVariantApplication, { instances: [{ role: ExecutionRole.Worker }] });

const ALL = { variantId: "v1", weightBps: 10_000 };
const PROFILES = { control: { profile: "test" }, variants: [{ ...ALL, profile: "economy" }] };

const MODES: readonly [string, Pick<CreateExperimentInput, "mode" | "control" | "variants">][] = [
  ["a split by profile", { mode: ExperimentMode.ProfileSplit, ...PROFILES }],
  [
    "a canary's build",
    {
      mode: ExperimentMode.BuildSplit,
      control: { buildId: "build-stable" },
      variants: [{ ...ALL, buildId: "build-canary" }],
    },
  ],
  ["a mirror", { mode: ExperimentMode.ShadowMirror, ...PROFILES }],
];

const tick = (at: string) =>
  ({ scheduleName: "asked", timeZone: "UTC", scheduledFor: at, firedAt: at }) as never;

const armOf = ({ experimentId, variantId, targetProfile, targetBuildId }: QueuedRootExecution) => ({
  ...{ experimentId, variantId, targetProfile, targetBuildId },
});

const NO_ARM = {
  experimentId: undefined,
  variantId: undefined,
  targetProfile: undefined,
  targetBuildId: undefined,
};

describe("#1665: a schedule's root beside an experiment that takes every root", () => {
  for (const [what, arms] of MODES)
    test(`stays on control and is not mirrored: ${what}`, async ({ app, clock }) => {
      await app.ready();
      const service = experimentsOfApp(app)?.service;
      if (service === undefined) throw new Error("the app is built");
      const { experimentId } = await service.create({
        ...{ name: "all", workflow: "slot-workflow", tenantScope: "default" },
        ...arms,
        // no worker of the canary's build is here: an experiment that nobody runs is not to be aborted while the slot comes
        guardrails: { targetBuildOfflineGrace: hours(1) },
      });
      const { calls } = vi.spyOn(app.resolve(RootExecutionQueueRepository), "enqueue").mock;
      const queued = () => calls.map(([row]) => row);

      await pass(clock, minutes(5));

      expect(queued().map((row) => row.scheduleSlotKey !== undefined)).toEqual([true]);
      expect(queued().map(armOf)).toEqual([NO_ARM]);

      // the experiment is at work: a root of app.enqueue is in its arm, or mirrored
      await app.enqueue(SlotStart, tick("2026-01-05T09:06:00.000Z"));
      await expect
        .poll(() => queued().filter((row) => row.variantId === "v1"))
        .toMatchObject([{ experimentId }]);
      expect(queued().filter((row) => row.scheduleSlotKey !== undefined)).toHaveLength(1);
    });
});

describe("#1665: a schedule's root that the application's own queue pins to a build", () => {
  for (const [what, targetBuildId, isStamped] of [
    ["is not stamped by the build that queues it", "build-canary", false],
    ["pinned to none, has this build's stamp", undefined, true],
  ] as const)
    test(what, async ({ app, clock }) => {
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);
      const enqueue = queue.enqueue.bind(queue);
      const saved: string[] = [];
      vi.spyOn(queue, "enqueue").mockImplementation((root) => {
        saved.push(root.executionId);
        return enqueue({ ...root, targetBuildId });
      });

      await pass(clock, minutes(5));

      expect(saved).toHaveLength(1);
      const [executionId = ""] = saved;
      const row = await queue.findByTenantIdAndExecutionId("default", executionId);
      expect(row?.targetBuildId).toBe(targetBuildId);
      const { builds } = app.resolve(ExecutionRecordRepository);
      const stamp = await builds.executionBuild("default", executionId);
      expect(stamp !== undefined).toBe(isStamped);
    });
});
