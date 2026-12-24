import { z } from "zod";
import { parsedStoredJson, readStoredRow } from "../../core/stored-json.js";
import { ScheduleOverlapPolicy } from "../../schedules/schedule-policies.js";
import type { ScheduleRow } from "../schedule-row.js";
import type {
  ScheduleBuild,
  ScheduleRecord,
  SkippedSlotCounts,
  UncountedSlots,
} from "../schedule-store-types.js";

/** The rows of `agboss_schedules` as the row the transitions move (#1615); the way back is in `sqlite-schedule-columns.ts`. */

const instant = z
  .number()
  .nullable()
  .transform((ms) => (ms === null ? undefined : new Date(ms)));
const text = z
  .string()
  .nullable()
  .transform((value) => value ?? undefined);
const flag = z.number().transform((value) => value === 1);

const StoredSchedule = z.object({
  application_name: z.string(),
  schedule_name: z.string(),
  tenant_id: z.string(),
  workflow: z.string(),
  start_name: z.string(),
  cadence_spec: z.string(),
  cadence_since: instant,
  time_zone: z.string(),
  calendar_spec: z.string(),
  overlap_policy: z.enum(ScheduleOverlapPolicy),
  is_enabled: flag,
  is_paused: flag,
  pause_reason: text,
  next_fire_at: instant,
  next_slot_at: instant,
  search_slot_at: instant,
  search_until: instant,
  passed_slot_at: instant,
  passed_until: instant,
  passed_cadence: text,
  passed_since: instant,
  last_slot_at: instant,
  dropped_slot_at: instant,
  last_fired_at: instant,
  active_execution_id: text,
  buffered_slot_at: instant,
  reserved_slot_at: instant,
  reserved_execution_id: text,
  reserved_tenant_id: text,
  reserved_is_held: z.number().nullable(),
  reserved_is_given_up: z.number().nullable(),
  reserved_skipped: text,
  reserved_uncounted: text,
  build_id: text,
  build_sequence: z.number().nullable(),
  takeover_build_id: text,
  takeover_build_sequence: z.number().nullable(),
  takeover_at: instant,
  resumed_at: instant,
  resumed_catches_up: z.number().nullable(),
  claim_instance_id: text,
  claim_token: z.number(),
  claim_until: instant,
  erased_at: instant,
});

const buildOf = (
  buildId: string | undefined,
  sequence: number | null,
): ScheduleBuild | undefined =>
  buildId === undefined || sequence === null ? undefined : { buildId, buildSequence: sequence };

/** The takeover and the lifted pause of a row: each is there whole or not at all. */
function notesOf(
  row: z.output<typeof StoredSchedule>,
): Pick<ScheduleRecord, "takeover" | "resumed"> {
  const from = buildOf(row.takeover_build_id, row.takeover_build_sequence);
  const { takeover_at: takenAt, resumed_at: resumedAt } = row;
  return {
    takeover: from === undefined || takenAt === undefined ? undefined : { from, at: takenAt },
    resumed:
      resumedAt === undefined
        ? undefined
        : { at: resumedAt, catchesUp: row.resumed_catches_up === 1 },
  };
}

/** The slots the reservation counts; none for a column that is empty. */
const skippedOf = (row: z.output<typeof StoredSchedule>): SkippedSlotCounts =>
  parsedStoredJson({
    what: "schedule",
    text: row.reserved_skipped ?? "{}",
    schema: z.record(z.string(), z.number()),
    ids: { schedule: row.schedule_name },
  });

const StoredUncounted = z.object({ from: z.number(), until: z.number(), cadence: z.string() });

/** Those the reservation has no number for. */
function uncountedOf(row: z.output<typeof StoredSchedule>): UncountedSlots | undefined {
  if (row.reserved_uncounted === undefined) return undefined;
  const { from, until, cadence } = parsedStoredJson({
    what: "schedule",
    text: row.reserved_uncounted,
    schema: StoredUncounted,
    ids: { schedule: row.schedule_name },
  });
  return { from: new Date(from), until: new Date(until), cadence };
}

/** The slots after the passed-over one: there whole or not at all. */
const restOf = ({
  passed_until: until,
  passed_cadence: cadence,
  passed_since: since,
}: z.output<typeof StoredSchedule>): ScheduleRecord["passedRest"] =>
  until === undefined || cadence === undefined ? undefined : { until, cadence, since };

/** Where the row goes on, and the fire it reserved. */
function openOf(
  row: z.output<typeof StoredSchedule>,
): Pick<ScheduleRecord, "nextFireAt" | "nextSlotAt" | "search" | "reserved"> {
  const { search_slot_at: from, search_until: until } = row;
  const { reserved_slot_at: slotAt, reserved_execution_id: executionId } = row;
  return {
    nextFireAt: row.next_fire_at,
    nextSlotAt: row.next_slot_at,
    search: from === undefined || until === undefined ? undefined : { slotAt: from, until },
    reserved:
      slotAt === undefined || executionId === undefined
        ? undefined
        : {
            ...{ slotAt, executionId, isHeld: row.reserved_is_held === 1 },
            isGivenUp: row.reserved_is_given_up === 1,
            tenantId: row.reserved_tenant_id ?? row.tenant_id,
            skipped: skippedOf(row),
            uncounted: uncountedOf(row),
          },
  };
}

/** A row of `agboss_schedules` as the row the transitions move. */
export function scheduleRowOf(stored: unknown): ScheduleRow {
  const row = readStoredRow({ what: "schedule", row: stored, schema: StoredSchedule });
  return {
    token: row.claim_token,
    claimedBy: row.claim_instance_id,
    claimedUntil: row.claim_until,
    record: {
      application: row.application_name,
      schedule: row.schedule_name,
      tenantId: row.tenant_id,
      workflow: row.workflow,
      start: row.start_name,
      cadence: row.cadence_spec,
      cadenceSince: row.cadence_since,
      timeZone: row.time_zone,
      calendar: row.calendar_spec,
      overlapPolicy: row.overlap_policy,
      isEnabled: row.is_enabled,
      isPaused: row.is_paused,
      pauseReason: row.pause_reason,
      ...openOf(row),
      passedSlotAt: row.passed_slot_at,
      passedRest: restOf(row),
      lastSlotAt: row.last_slot_at,
      droppedSlotAt: row.dropped_slot_at,
      lastFiredAt: row.last_fired_at,
      activeExecutionId: row.active_execution_id,
      bufferedSlotAt: row.buffered_slot_at,
      build: buildOf(row.build_id, row.build_sequence),
      ...notesOf(row),
      erasedAt: row.erased_at,
    },
  };
}
