import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import { ScheduleTickDto, SqliteDriver, Ttl, Workflow, WorkflowStart } from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { RecordingLogger } from "../../helpers/log.js";
import { onStart } from "../../helpers/flow.js";
import { DigestAction, scheduleWith, SlotFinish, SlotWorkflow } from "./firing.application.js";

@WorkflowStart({
  name: "later-workflow-start",
  description: "What the first build has not",
  input: ScheduleTickDto,
})
class LaterStart {}

@Workflow({
  name: "later-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(LaterStart).toAction(DigestAction).toFinish(SlotFinish)],
})
class LaterWorkflow {}

/**
 * #1615 — two builds of one application on one database: the second has a workflow more, so its snapshot is another one, and it can
 * run what the first one queued once it reads that one's.
 */
export function twoVersions(): { readonly former: Class; readonly next: Class } {
  @DatabaseStorage({
    driver: SqliteDriver.inMemory(),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
  })
  class SharedStorage {}

  const of = (version: string, workflows: readonly Class[]): Class => {
    @Application({
      name: "scheduled-application",
      version,
      workflows,
      schedules: [scheduleWith()],
      providers: [RecordingLogger],
      budgets: TEST_BUDGETS,
      storage: SharedStorage,
    })
    class VersionedApplication {}
    return VersionedApplication;
  };
  return { former: of("1.0.0", [SlotWorkflow]), next: of("2.0.0", [SlotWorkflow, LaterWorkflow]) };
}
