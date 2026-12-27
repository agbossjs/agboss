// The mutation shards of the schedules (#1615, split in #1609), apart from stryker.config.mjs, which holds the file-size limit.
/**
 * The `schedules` shard (split in #1609): the slots of a `@Schedule` — the cron grammar, its DST-safe slots, the
 * working calendar's filter, the rules and decorator, and `describe`.
 */
export function schedulesShard() {
  return {
    configFile: "vitest.mutation-schedules.config.ts",
    mutate: [
      "src/schedules/{calendar-probes,cron-parser,cron-slots,declared-schedule,due-slots,former-slots,interval-slots,schedule-cadence,schedule-calendar,schedule-input-rules,schedule-next,schedule-option-rules,schedule-overlay,schedule-policies,schedule-rules,schedule-tick.dto,schedule.decorator,slot-rest}.ts",
      "src/describe/schedules.ts",
    ],
  };
}

/**
 * The `schedules-run` shard (split from `schedules`, #1609): planning, firing, reservations, timeouts, the scheduler,
 * app commands and operator actions, the schedule worker, and meters.
 */
export function schedulesRunShard() {
  return {
    configFile: "vitest.mutation-schedules-run.config.ts",
    mutate: [
      "src/schedules/{schedule-evaluation,schedule-fire,schedule-firing,schedule-past-reserved,schedule-plan,schedule-reserved,schedule-timeout,scheduler,waiting-run}.ts",
      "src/app/{scheduled-root,scheduled-root-look,triggered-root,manual-slot-key,schedule-commands,schedule-operator}.ts",
      "src/application/{schedule-worker,schedule-worker-start,declared-schedules,schedule-calls,schedule-trigger,schedule-warnings}.ts",
      "src/metrics/schedule-meters.ts",
    ],
  };
}

/**
 * The `schedules-stores` shard (split from `schedules`, #1609): the in-memory and SQLite schedule repositories,
 * rows, steps, sync, and report.
 */
export function schedulesStoresShard() {
  return {
    configFile: "vitest.mutation-schedules-stores.config.ts",
    mutate: [
      "src/schedules/{schedule-sync,schedule-report}.ts",
      "src/infrastructure/{schedule-row,schedule-declared-row,schedule-open-slots,schedule-ownership,schedule-steps,schedule-reservation-steps,schedule.repository,in-memory-schedule.repository}.ts",
      "src/infrastructure/sqlite/{sqlite-schedule.repository,sqlite-schedule-schema,sqlite-schedule-rows,sqlite-schedule-columns,sqlite-schedule-tables}.ts",
    ],
  };
}
