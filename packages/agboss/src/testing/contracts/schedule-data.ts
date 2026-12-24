import type { VirtualClock } from "../clock.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type {
  ClaimedSchedule,
  ScheduleBuild,
  ScheduleClaim,
  ScheduleClaimOptions,
  ScheduleDefinition,
  ScheduleEvaluation,
  ScheduleRecord,
  ScheduleRepository,
} from "../../infrastructure/schedule.repository.js";
import { definedOf } from "../../infrastructure/clock.js";
import { minutes, ms } from "../../units/index.js";

/** The schedules of the schedule contract (#1615): one application, slots a minute apart, the first at the case's start. */

export const APPLICATION = "contract-application";
export const OTHER_APPLICATION = "other-application";

const START = Date.parse("2026-01-05T09:00:00.000Z");

/** The instant `minute` minutes after the contract's start; slots sit on whole ones. */
export const at = (minute: number): Date => new Date(START + minute * 60_000);

/** Moves the case's clock, the stores' time, on to `at(minute)`. */
export const clockTo = (clock: VirtualClock, minute: number): Promise<void> =>
  clock.advance(ms(at(minute).getTime() - clock.now().getTime()));

export const OLD_BUILD: ScheduleBuild = { buildId: "build-1", buildSequence: 1 };
export const NEW_BUILD: ScheduleBuild = { buildId: "build-2", buildSequence: 2 };

/** A next slot at `at(minute)` that no calendar defers. */
export const dueAt = (
  minute: number,
): { readonly nextFireAt: Date; readonly nextSlotAt: Date } => ({
  nextFireAt: at(minute),
  nextSlotAt: at(minute),
});

/** The cadence of the contract's schedule. */
export const MINUTELY = 'cron "* * * * *" in UTC';

/** A schedule due first at `at(0)`. */
export const definitionOf = (more: Partial<ScheduleDefinition> = {}): ScheduleDefinition => ({
  schedule: "nightly-schedule",
  tenantId: "t-1",
  workflow: "digest-workflow",
  start: "digest-workflow-start",
  cadence: MINUTELY,
  timeZone: "UTC",
  calendar: "none",
  overlapPolicy: ScheduleOverlapPolicy.Skip,
  isEnabled: true,
  ...dueAt(0),
  ...more,
});

export const KEY = { application: APPLICATION, schedule: "nightly-schedule" } as const;

/** The fire of the slot at the start, and the one of a slot after it. */
export const FIRE = { slotAt: at(0), executionId: "e-1" } as const;
export const LATER_FIRE = { slotAt: at(1), executionId: "e-2" } as const;

/** The slots the look that reserved `FIRE` passed over before it, by reason; one of the reasons is none this build has. */
export const SKIPPED = { misfire: 1_200, overlap: 1, "reason-of-another-build": 3 } as const;

/** What the row says of `FIRE` once `reservedIn` reserved it. */
export const RESERVED = {
  ...FIRE,
  skipped: SKIPPED,
  tenantId: "t-1",
  isHeld: false,
  isGivenUp: false,
} as const;

/** An evaluation that goes on at `minute` and leaves nothing behind. */
export const goingOn = (
  minute: number,
  more: Partial<ScheduleEvaluation> = {},
): ScheduleEvaluation => ({
  ...{ ...dueAt(minute), activeExecutionId: undefined, bufferedSlotAt: undefined },
  ...more,
});

/** A claim that holds for a minute. */
export const claimOf = (more: Partial<ScheduleClaimOptions> = {}): ScheduleClaimOptions => ({
  instanceId: "instance-1",
  holdFor: () => minutes(1),
  limit: 10,
  ...more,
});

/** The names of what is claimed now. */
export const claimedNames = async (
  store: ScheduleRepository,
  more: Partial<ScheduleClaimOptions> = {},
): Promise<readonly string[]> =>
  (await store.claimDue(APPLICATION, claimOf(more))).map(({ record }) => record.schedule);

/** The one schedule that is due now, claimed; by an instance of `build`. */
export async function claimedNow(
  store: ScheduleRepository,
  build?: ScheduleBuild,
): Promise<ClaimedSchedule> {
  const [claimed] = await store.claimDue(APPLICATION, claimOf({ build }));
  return definedOf(claimed, "the contract's schedule is due");
}

/** Declares the contract's schedule. */
export async function declared(
  store: ScheduleRepository,
  more: Partial<ScheduleDefinition> = {},
): Promise<void> {
  await store.declare(APPLICATION, [definitionOf(more)]);
}

/** Declares the contract's schedule, claims it and commits `evaluation`. */
export async function evaluated(
  store: ScheduleRepository,
  evaluation: ScheduleEvaluation,
  more: Partial<ScheduleDefinition> = {},
): Promise<void> {
  await declared(store, more);
  await store.commitEvaluation((await claimedNow(store)).claim, evaluation);
}

/** Declares the contract's schedule and reserves `FIRE`, as an instance that then died. */
export async function reservedIn(
  store: ScheduleRepository,
  more: Partial<ScheduleDefinition> = {},
): Promise<ScheduleClaim> {
  await declared(store, more);
  const { claim } = await claimedNow(store);
  await store.reserveFire(claim, { ...FIRE, skipped: SKIPPED });
  return claim;
}

/** The contract's schedule as `store` holds it. */
export async function recordIn(store: ScheduleRepository): Promise<ScheduleRecord> {
  const found = (await store.list(APPLICATION)).find(({ schedule }) => schedule === KEY.schedule);
  return definedOf(found, "the contract's schedule is declared");
}
