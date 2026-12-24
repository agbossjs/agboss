import type { Class } from "../../../src/components/injection.js";
import { Application } from "../../../src/application/application.js";
import { SqliteDriver } from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { defineStorageDriver, StorageRole } from "../../../src/stores/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { LeaseLog, LeaseWorkflow } from "../../infrastructure/fixtures/lease.workflow.js";

/** The clerk's workflow (`lease.workflow.ts`) on one of the two built-in store sets, new per call, shared by a test's instances. */
export function leaseApplicationOn(on: "sqlite" | "memory"): Class {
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
  })
  class LeaseStorage {}

  @Application({
    name: "lease-stores-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [LeaseWorkflow],
    observers: [LeaseLog],
    budgets: TEST_BUDGETS,
    storage: LeaseStorage,
  })
  class LeaseStoresApplication {}
  return LeaseStoresApplication;
}
