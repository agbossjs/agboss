import {
  Application,
  DatabaseStorage,
  SqliteDriver,
  secret,
} from "../../../../../agboss/src/index.js";
import {
  defineStorageDriver,
  StorageRole,
  type StorageSchemaReport,
} from "../../../../../agboss/src/stores/index.js";
import { asFixture } from "../../../../../agboss/tests/helpers/as-fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestWorkflow } from "../../../../../agboss/tests/fixtures/test-workflow/test.workflow.js";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";
import { hours } from "../../../../../agboss/src/units/index.js";

/**
 * What the fixture's driver says of its schema and how it migrates (#1624): a test sets `report` (the schema as the
 * driver reads it) and reads `applied` (what its migration did, in order). Held on `globalThis`, so the module the CLI
 * loads and the module the test imports are one.
 */
export interface DbFixture {
  report: StorageSchemaReport | undefined;
  /** An error the driver throws from `inspectSchema` (a connection that failed). */
  failWith: Error | undefined;
  readonly applied: string[];
}

const FIXTURE = Symbol.for("agboss.cli.db-fixture");
const holder = asFixture<Record<symbol, DbFixture | undefined>>(globalThis);
export const dbFixture: DbFixture = (holder[FIXTURE] ??= {
  report: undefined,
  failWith: undefined,
  applied: [],
});

const sqlite = SqliteDriver({ path: ":memory:" });

const driver = defineStorageDriver({
  role: StorageRole.Database,
  backend: "fixture-sql",
  describes: "fixture-sql (schema public)",
  settings: sqlite.settings,
  providers: sqlite.providers,
  coordinationStores: sqlite.coordinationStores,
  leaseStore: sqlite.leaseStore,
  inspectSchema: () =>
    dbFixture.failWith === undefined
      ? Promise.resolve(dbFixture.report ?? emptyReport())
      : Promise.reject(dbFixture.failWith),
  migrate: () => {
    const steps = (dbFixture.report?.pending ?? []).map((step) => step.name);
    dbFixture.applied.push(...steps);
    return Promise.resolve({ applied: steps });
  },
});

function emptyReport(): StorageSchemaReport {
  return {
    backend: "fixture-sql",
    target: "fixture-sql (schema public)",
    appliedVersion: 1,
    expectedVersion: 1,
    applied: [],
    pending: [],
    liveLeases: 0,
    liveInstances: 0,
    rollout: "current",
  };
}

@DatabaseStorage({
  name: "db-fixture-storage",
  driver,
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
  idempotencySecret: secret("AGBOSS_FIXTURE_DB_IDEMPOTENCY"),
})
export class DbFixtureStorage {}

/** `agboss db` fixture (#1624): a database driver whose schema report and migration the test controls. */
@Application({
  modelProvider: TestModelProvider,
  name: "db-fixture-application",
  version: "1.0.0",
  workflows: [TestWorkflow],
  budgets: TEST_BUDGETS,
  storage: DbFixtureStorage,
})
export class DbFixtureApplication {}
