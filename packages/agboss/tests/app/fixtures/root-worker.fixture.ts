import type { Class } from "../../../src/components/injection.js";
import { Application } from "../../../src/application/application.js";
import { SqliteDriver } from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { JobSearch, RunIds } from "./run-input.workflow.js";

/**
 * The job search application on SQLite — a new one per call, with a temporary file of its own that every instance of the test
 * shares: no row, id or lease of an earlier test is in it.
 */
export function jobSearchSqliteApplication(): Class {
  @DatabaseStorage({
    driver: SqliteDriver.inMemory(),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
  })
  class RootWorkerSqliteStorage {}

  @Application({
    name: "job-search-sqlite-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [JobSearch],
    observers: [RunIds],
    budgets: TEST_BUDGETS,
    storage: RootWorkerSqliteStorage,
  })
  class JobSearchSqliteApplication {}
  return JobSearchSqliteApplication;
}
