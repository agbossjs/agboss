import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type {
  ClaimedSchedule,
  ScheduleBuild,
  ScheduleClaimOptions,
  ScheduleDefinition,
  ScheduleRecord,
  ScheduleRepository,
} from "../../infrastructure/schedule.repository.js";
import { definedOf } from "../../infrastructure/clock.js";

/** The schedules of the schedule contract (#1615): one application, slots a minute apart. */

export const APPLICATION = "contract-application";
export const OTHER_APPLICATION = "other-application";

const START = Date.parse("2026-01-05T09:00:00.000Z");

/** The instant `minutes` after the contract's start; slots sit on whole ones. */
export const at = (minutes: number): Date => new Date(START + minutes * 60_000);

export const OLD_BUILD: ScheduleBuild = { buildId: "build-1", buildSequence: 1 };
export const NEW_BUILD: ScheduleBuild = { buildId: "build-2", buildSequence: 2 };

/** A schedule due first at `at(0)`. */
export const definitionOf = (more: Partial<ScheduleDefinition> = {}): ScheduleDefinition => ({
  schedule: "nightly-schedule",
  tenantId: "t-1",
  workflow: "digest-workflow",
  start: "digest-workflow-start",
  cadence: 'cron "* * * * *" in UTC',
  timeZone: "UTC",
  overlapPolicy: ScheduleOverlapPolicy.Skip,
  isEnabled: true,
  nextFireAt: at(0),
  ...more,
});

export const KEY = { application: APPLICATION, schedule: "nightly-schedule" } as const;

/** A claim at `now`, over a minute later. */
export const claimAt = (
  now: Date,
  more: Partial<ScheduleClaimOptions> = {},
): ScheduleClaimOptions => ({
  instanceId: "instance-1",
  now,
  until: () => new Date(now.getTime() + 60_000),
  limit: 10,
  ...more,
});

/** The one schedule that is due at `now`, claimed; by an instance of `build`. */
export async function claimedAt(
  store: ScheduleRepository,
  now: Date,
  build?: ScheduleBuild,
): Promise<ClaimedSchedule> {
  const [claimed] = await store.claimDue(APPLICATION, claimAt(now, { build }));
  return definedOf(claimed, "the contract's schedule is due");
}

/** Declares the contract's schedule and gives its record's reader. */
export async function declared(
  store: ScheduleRepository,
  more: Partial<ScheduleDefinition> = {},
): Promise<void> {
  await store.declare(APPLICATION, [definitionOf(more)]);
}

/** The contract's schedule as `store` holds it. */
export async function recordIn(store: ScheduleRepository): Promise<ScheduleRecord> {
  const found = (await store.list(APPLICATION)).find(({ schedule }) => schedule === KEY.schedule);
  return definedOf(found, "the contract's schedule is declared");
}
