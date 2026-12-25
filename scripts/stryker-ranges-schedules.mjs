// The mutation shard of the schedules (#1615), apart from stryker.config.mjs, which holds the file-size limit.
/**
 * The `schedules` shard: the slots of a `@Schedule` — the cron grammar, its DST-safe slots (a gap fires once at the transition, an
 * overlap once on its first pass), the working calendar's Skip / NextWorkingInstant filter — and the store the slots are kept in.
 */
export function schedulesShard() {
  return {
    configFile: "vitest.mutation-schedules.config.ts",
    mutate: [
      "src/schedules/{cron-parser,cron-slots,calendar-probes,schedule-calendar,interval-slots,schedule-policies,schedule.decorator,schedule-overlay,schedule-cadence,schedule-rules,schedule-option-rules,schedule-input-rules,schedule-tick.dto,schedule-sync,slot-rest,former-slots,due-slots,schedule-next,schedule-plan,schedule-past-reserved,schedule-report,schedule-timeout,declared-schedule,schedule-evaluation,schedule-fire,schedule-reserved,schedule-firing,waiting-run,scheduler}.ts",
      "src/app/{scheduled-root,scheduled-root-look,triggered-root,manual-slot-key,schedule-commands,schedule-operator}.ts",
      "src/application/{schedule-worker,schedule-worker-start,declared-schedules,schedule-calls,schedule-trigger}.ts",
      "src/application/schedule-warnings.ts",
      "src/infrastructure/{schedule-row,schedule-declared-row,schedule-open-slots,schedule-ownership,schedule-steps,schedule-reservation-steps,schedule.repository,in-memory-schedule.repository}.ts",
      "src/infrastructure/sqlite/{sqlite-schedule.repository,sqlite-schedule-schema,sqlite-schedule-rows,sqlite-schedule-columns,sqlite-schedule-tables}.ts",
      "src/describe/schedules.ts",
      "src/metrics/schedule-meters.ts",
    ],
  };
}
