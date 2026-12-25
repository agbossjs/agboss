import type { CliCode } from "./cli-codes.js";
import { codesOf } from "./cli-codes-remote.js";

/** The failures of `agboss schedules` (#1615). */
export const SCHEDULE_CODES: readonly CliCode[] = [
  ...codesOf("usage", [
    [
      "schedule.unknown",
      "the tenant has no schedule of this name, or no worker has declared it yet",
      "agboss schedules list --all-tenants names them, each with its tenant; pass it with --tenant",
    ],
    [
      "schedule.key-unsupported",
      "--idempotency-key was given and the application's storage has no secret to keep it by",
      "set idempotencySecret in @DatabaseStorage",
    ],
  ]),
  ...codesOf("conflict", [
    [
      "schedule.tenant-erased",
      "the schedule's tenant was erased: it never fires again unless app.readmitTenant lets the tenant begin anew",
    ],
    [
      "schedule.disabled",
      "the schedule is disabled, or the build that runs it no longer declares it: nothing was started",
    ],
    [
      "schedule.not-declared",
      "the build that was asked does not declare the schedule as the store has it, so it cannot make the run's input",
      "run the command from the build that runs the schedule, or --remote against an instance of it",
    ],
    [
      "schedule.reason-not-maskable",
      "a --reason was given, and the build that was asked has not the workflow whose PII policies mask it",
      "leave --reason out, or ask a build that has the workflow",
    ],
    [
      "schedule.key-taken",
      "the --idempotency-key was used in this tenant for something else: nothing was started",
      "take a key of its own for this run",
    ],
  ]),
];
