import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import {
  PiiKind,
  PiiPolicy,
  Schedule,
  ScheduleTickDto,
  secret,
  SqliteDriver,
  Ttl,
  Workflow,
  WorkflowStart,
  type ScheduleOptions,
  type ScheduleTick,
} from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { DigestAction, EVERY_FIVE, SlotFinish, SlotStart } from "./firing.application.js";

/** #1615 AC4: an application whose operator pauses, resumes and triggers its schedules; its workflow masks e-mail addresses. */

export const CONTROLLED = "controlled-application";
export const CONTROLLED_IDEMPOTENCY_VARIABLE = "CONTROLLED_IDEMPOTENCY_SECRET";

/** The ticks the schedules made an input of, in order. */
export const ticks: ScheduleTick[] = [];

@PiiPolicy({
  name: "operator-email-pii-policy",
  description: "Hides e-mail addresses",
  rules: [PiiKind.Email.mask()],
})
class OperatorEmailPiiPolicy {}

@Workflow({
  name: "controlled-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  piiPolicies: [OperatorEmailPiiPolicy],
  flow: [onStart(SlotStart).toAction(DigestAction).toFinish(SlotFinish)],
})
class ControlledWorkflow {}

@WorkflowStart({
  name: "other-workflow-start",
  description: "The same slot, for another workflow",
  input: ScheduleTickDto,
})
export class OtherStart {}

@Workflow({
  name: "other-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(OtherStart).toAction(DigestAction).toFinish(SlotFinish)],
})
class OtherWorkflow {}

/** A schedule that keeps the ticks it is asked about. */
export function tickedSchedule(options: Partial<ScheduleOptions<typeof SlotStart>> = {}): Class {
  @Schedule({ ...EVERY_FIVE, ...options } as ScheduleOptions<typeof SlotStart>)
  class TickedSchedule {
    buildInput(tick: ScheduleTick): never {
      ticks.push(tick);
      return {
        scheduleName: tick.scheduleName,
        scheduledFor: tick.scheduledFor.toISOString(),
        firedAt: tick.firedAt.toISOString(),
        timeZone: tick.timeZone,
      } as never;
    }
  }
  return TickedSchedule;
}

function controlledStorage(): Class {
  @DatabaseStorage({
    driver: SqliteDriver.inMemory(),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
    idempotencySecret: secret(CONTROLLED_IDEMPOTENCY_VARIABLE),
  })
  class ControlledStorage {}
  return ControlledStorage;
}

function applicationOn(
  storage: Class,
  version: string,
  schedules: readonly Class[],
  workflows: readonly Class[] = [ControlledWorkflow],
): Class {
  @Application({
    name: CONTROLLED,
    version,
    workflows,
    schedules,
    providers: [RecordingLogger],
    budgets: TEST_BUDGETS,
    storage,
  })
  class ControlledApplication {}
  return ControlledApplication;
}

/** The application with these schedules, on a SQLite file of its own (two tests of one class would share it) and an idempotency secret. */
export const controlledApplication = (...schedules: readonly Class[]): Class =>
  applicationOn(controlledStorage(), "1.0.0", schedules);

/**
 * Two builds on one database: the schedule of the first starts the controlled workflow, that of the second the other one.
 * `keepsWorkflow`: whether the second still has the controlled workflow.
 */
export function twoBuilds(keepsWorkflow: boolean): {
  readonly former: Class;
  readonly next: Class;
} {
  const storage = controlledStorage();
  const moved = tickedSchedule({ start: OtherStart });
  return {
    former: applicationOn(storage, "1.0.0", [tickedSchedule()]),
    next: applicationOn(
      storage,
      "2.0.0",
      [moved],
      keepsWorkflow ? [ControlledWorkflow, OtherWorkflow] : [OtherWorkflow],
    ),
  };
}
