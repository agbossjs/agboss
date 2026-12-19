/**
 * #1559: an application's service injects `RateLimitRepository` (or the child queue, the other
 * store that waits on the runtime's clock). The stores' own dependency on the runtime clock is
 * framework-internal — the application's container registers it — so `agboss check` (the graph
 * check) must not report it as unregistered, with the store in-memory or on SQLite.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication } from "../../src/application/create-app.js";
import { Application } from "../../src/application/application.js";
import { DatabaseStorage, SqliteDriver } from "../../src/storage/index.js";
import { hours, days } from "../../src/units/index.js";
import {
  Agent,
  Injectable,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { RateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { testDefaults } from "../helpers.js";
import { onStart } from "../helpers/flow.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

/** The factory's case: a service that takes a slot of a shared limit itself. */
@Injectable({ deps: [RateLimitRepository, ChildExecutionQueueRepository] })
class HeavySlots {
  constructor(
    readonly limits: RateLimitRepository,
    readonly queue: ChildExecutionQueueRepository,
  ) {}
}

@DatabaseStorage({
  name: "slots-storage",
  driver: SqliteDriver({ path: ":memory:" }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
class SlotsStorage {}

const applicationOver = (storage?: typeof SlotsStorage) => {
  @WorkflowStart({
    name: "slots-start-workflow-start",
    description: "Start",
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    name: "slots-finish-workflow-finish",
    description: "Done",
    output: WorkflowFinishTextDto,
  })
  class Finish {}
  @Agent({
    name: "slots-agent",
    description: "Answers",
    prompt: inline("Answer."),
    model: "test/alpha",
  })
  class Answerer {}
  @Workflow({
    name: "slots-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    defaults: testDefaults,
    flow: [onStart(Start).toAgent(Answerer).toFinish(Finish)],
    providers: [HeavySlots],
  })
  class Flow {}
  @Application({
    name: "slots-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [Flow],
    ...(storage === undefined ? {} : { storage }),
    budgets: TEST_BUDGETS,
  })
  class SlotsApplication {}
  return SlotsApplication;
};

const layouts: readonly (readonly [string, typeof SlotsStorage | undefined])[] = [
  ["the built-in in-memory stores", undefined],
  ["the SQLite stores", SlotsStorage],
];

describe("#1559: a service depending on the rate limits and the child queue", () => {
  it.each(layouts)("passes the application's assembly checks on %s", async (_name, storage) => {
    const assembled = await applicationOf(applicationOver(storage));
    expect(assembled).toBeDefined();
  });

  it.each(layouts)("is created with the store's runtime clock on %s", async (_name, storage) => {
    const built = await buildApplication(await applicationOf(applicationOver(storage)), {
      processEnv: {},
      gateway: createScriptedGateway(new ScriptBook()),
    });
    const slots = built.workflows[0]?.app.resolve(HeavySlots);
    expect(slots?.limits).toBe(built.infrastructure.rateLimits);
    await built.app.close();
  });
});
