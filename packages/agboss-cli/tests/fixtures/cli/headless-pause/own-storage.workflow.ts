import {
  Action,
  Application,
  Channel,
  ChannelOutcome,
  DatabaseStorage,
  defineEnv,
  env,
  ExternalTask,
  PauseRespondent,
  SqliteDriver,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "@agboss/core";
import { Bool, Text } from "@agboss/core/dto";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";
import { days, hours, seconds } from "@agboss/core/units";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import { onStart } from "../../../../../agboss/tests/flow/fixtures/paths.js";

/**
 * #998 PR 2: an application with its own `@DatabaseStorage` — `.agboss/cli.sqlite` must never be
 * created or collide with the application's configured database.
 */

const ownStorageEnv = defineEnv({
  dbPath: env("OWN_APP_SQLITE_PATH"),
});

@DatabaseStorage({
  name: "own-sqlite-database-storage",
  description: "The application's own SQLite file",
  driver: SqliteDriver({ path: ownStorageEnv.dbPath }),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
})
export class OwnSqliteDatabaseStorage {}

export class OwnAskDto {
  @Text({ prompt: "note" })
  note!: string;
}

export class OwnDecisionDto {
  @Bool({ prompt: "ok" })
  ok!: boolean;
}

@ExternalTask({
  name: "own-storage-external-task",
  description: "Pauses in the application's own database",
  input: OwnAskDto,
  output: OwnDecisionDto,
  respondent: PauseRespondent.Owner,
  timeout: days(30),
})
export class OwnStorageExternalTask {}

@Channel({
  name: "own-storage-channel",
  description: "Waits in the application's own database",
  target: OwnStorageExternalTask,
  ttl: days(1),
})
export class OwnStorageChannel {
  send(): Promise<ChannelOutcome<OwnStorageExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Action({
  timeout: seconds(30),
  name: "own-storage-action",
  description: "Finishes after pause",
  effect: "read-only",
  input: { ask: OwnAskDto, decision: OwnDecisionDto },
  output: OwnAskDto,
})
export class OwnStorageAction {
  execute(input: {
    readonly ask: OwnAskDto;
    readonly decision: OwnDecisionDto;
  }): Promise<OwnAskDto> {
    return Promise.resolve({ note: `${input.ask.note}:${String(input.decision.ok)}` });
  }
}

@WorkflowStart({
  name: "own-storage-workflow-start",
  description: "Pauses on own storage",
  input: OwnAskDto,
})
export class OwnStorageWorkflowStart {}

@WorkflowFinish({
  name: "own-storage-workflow-finish",
  description: "Finished on own storage",
  output: OwnAskDto,
})
export class OwnStorageWorkflowFinish {}

@Workflow({
  name: "own-storage-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(OwnStorageWorkflowStart)
      .toExternalTask(OwnStorageExternalTask)
      .toAction(OwnStorageAction)
      .toFinish(OwnStorageWorkflowFinish),
  ],
})
export class OwnStorageWorkflow {}

@Application({
  name: "own-storage-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: OwnSqliteDatabaseStorage,
  workflows: [OwnStorageWorkflow],
  budgets: TEST_BUDGETS,
  channels: [OwnStorageChannel],
})
export class OwnStorageApplication {}
