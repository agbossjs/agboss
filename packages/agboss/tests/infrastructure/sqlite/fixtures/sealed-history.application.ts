import { SqliteExecutionHistoryRepository } from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { hours } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
} from "../../../flow/fixtures/eval-desk.fixture.js";
import { sqliteTestStorage } from "./sqlite-test-storage.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";

/** #1621 — the refunds desk with a `piiSecret` (`AGBOSS_SEAL_TEST_SECRET`): `agboss executions export` seals its records. */
@Application({
  name: "sealed-history-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({
    only: [SqliteExecutionHistoryRepository],
    pii: { secret: "AGBOSS_SEAL_TEST_SECRET", previous: "AGBOSS_SEAL_TEST_PREVIOUS" },
  }),
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,

  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class SealedHistoryApplication {}
