import type { Class } from "../../../src/components/injection.js";
import { Application } from "../../../src/application/application.js";
import { SqliteDriver, secret } from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { defineStorageDriver, StorageRole } from "../../../src/stores/index.js";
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

/** The variable the sealed job search application reads its `piiSecret` from: set by the test. */
export const SEALED_ROOT_PII_VARIABLE = "ROOT_WORKER_PII_SECRET";
export const SEALED_ROOT_IDEMPOTENCY_VARIABLE = "ROOT_WORKER_IDEMPOTENCY_SECRET";

/** The job search application with `piiSecret` named (its queued payloads are sealed), on SQLite or on the in-memory stores. */
export function sealedJobSearchApplication(on: "sqlite" | "memory"): Class {
  @DatabaseStorage({
    driver:
      on === "sqlite"
        ? SqliteDriver.inMemory()
        : defineStorageDriver({
            role: StorageRole.Database,
            backend: "in-memory",
            describes: "in memory",
            settings: { kind: "in-memory" },
            providers: [],
          }),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
    piiSecret: secret(SEALED_ROOT_PII_VARIABLE),
    idempotencySecret: secret(SEALED_ROOT_IDEMPOTENCY_VARIABLE),
  })
  class SealedRootStorage {}

  @Application({
    name: "job-search-sealed-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [JobSearch],
    observers: [RunIds],
    budgets: TEST_BUDGETS,
    storage: SealedRootStorage,
  })
  class SealedJobSearchApplication {}
  return SealedJobSearchApplication;
}
