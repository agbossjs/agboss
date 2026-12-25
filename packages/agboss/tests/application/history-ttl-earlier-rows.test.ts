/**
 * #1318 — a workflow switched to `Ttl.None` while one of its runs rests paused: the row an earlier version of the
 * application kept of that run, its input included, has no end, so no sweep could ever take it. When the run ends —
 * finished, cancelled — its row loses its payload and gets its end, and the next look of the sweep removes it.
 */
import { describe, expect, vi } from "vitest";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Application,
  ExecutionHistoryRepository,
  ExecutionHistoryStatus,
  ExecutionStatus,
  ExternalTask,
  PauseRespondent,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type AnyTenantApp,
} from "../../src/index.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { answerOf, execute, onStart } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

@WorkflowStart({
  name: "switched-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
class SwitchedStart {}

@ExternalTask({
  name: "switched-external-task",
  description: "A person answers",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(4),
})
class SwitchedTask {}

@WorkflowFinish({
  name: "switched-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class SwitchedFinish {}

/** The workflow as it is now: it keeps no history; an earlier version of it did. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "switched-workflow",
  version: "2.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [onStart(SwitchedStart).toExternalTask(SwitchedTask).toFinish(SwitchedFinish)],
})
class SwitchedWorkflow {}

const application = {
  modelProvider: TestModelProvider,
  version: "2.0.0",
  workflows: [SwitchedWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
  providers: [RecordingLogger],
};

@Application({ ...application, name: "switched-application" })
class SwitchedApplication {}

@Application({
  ...application,
  name: "sqlite-switched-application",
  storage: sqliteTestStorage(),
})
class SqliteSwitchedApplication {}

type Resolving = Pick<AnyTenantApp, "resolve">;

const rowsOf = (app: Resolving, executionId: string) =>
  app.resolve(ExecutionHistoryRepository).findAllByExecutionId(executionId);

/** The row the version before kept of the run that rests: paused, with its input. */
async function keptByTheVersionBefore(app: Resolving, executionId: string): Promise<void> {
  const { endedAt: _none, ...resting } = recordOf(executionId, {
    tenantId: "default",
    status: ExecutionHistoryStatus.Paused,
    input: { text: "my card is 4111" },
    workflow: {
      name: "switched-workflow",
      version: "1.0.0",
      startedVersion: "1.0.0",
      configHash: "c0ffee",
    },
  });
  await app.resolve(ExecutionHistoryRepository).save(resting);
}

const applications = [
  ["in memory", testWith(SwitchedApplication)],
  ["on SQLite", testWith(SqliteSwitchedApplication, { storage: "listed" })],
] as const;

describe.each(applications)("#1318: Ttl.None and a run that was paused (%s)", (_name, test) => {
  test("the row stays while the run rests, and goes once it finished", async ({ app, clock }) => {
    const paused = await execute(app, SwitchedStart, { text: "my card is 4111" });
    expect(await rowsOf(app, paused.executionId)).toEqual([]);
    await keptByTheVersionBefore(app, paused.executionId);
    await clock.advance(minutes(10));
    expect(await rowsOf(app, paused.executionId)).toHaveLength(1);

    const done = await app.resume(answerOf(paused, { text: "yes" }));

    expect(done.status).toBe(ExecutionStatus.Finished);
    const [ended] = await rowsOf(app, paused.executionId);
    expect(ended).toMatchObject({ status: ExecutionHistoryStatus.Finished, input: null });
    expect(ended?.endedAt).toBeDefined();
    await clock.advance(minutes(2));
    expect(await rowsOf(app, paused.executionId)).toEqual([]);
  });

  test("a paused run that is cancelled takes its row with it", async ({ app, clock }) => {
    const paused = await execute(app, SwitchedStart, { text: "my card is 4111" });
    await keptByTheVersionBefore(app, paused.executionId);

    await app.cancel(paused.threadId, {});

    const [ended] = await rowsOf(app, paused.executionId);
    expect(ended).toMatchObject({ status: ExecutionHistoryStatus.Cancelled, input: null });
    await clock.advance(minutes(2));
    expect(await rowsOf(app, paused.executionId)).toEqual([]);
  });

  test("a run no earlier version kept a row of leaves none", async ({ app }) => {
    const paused = await execute(app, SwitchedStart, { text: "new" });

    await app.resume(answerOf(paused, { text: "yes" }));

    expect(await rowsOf(app, paused.executionId)).toEqual([]);
  });

  test("a history store that does not answer is a warning, never the run's failure", async ({
    app,
  }) => {
    resetLogged();
    const paused = await execute(app, SwitchedStart, { text: "my card is 4111" });
    vi.spyOn(
      app.resolve(ExecutionHistoryRepository),
      "findByTenantIdAndExecutionId",
    ).mockRejectedValue(new Error("the history store is away"));

    const done = await app.resume(answerOf(paused, { text: "yes" }));

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(logged.map(({ code }) => code)).toContain("execution-history.failed");
  });
});
