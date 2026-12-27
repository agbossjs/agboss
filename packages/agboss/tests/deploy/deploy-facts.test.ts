/** #1617: what `agboss deploy` reads from an assembled application, and the role a workload names. */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { deployFactsOf } from "../../src/deploy/index.js";
import { DEFAULT_DRAIN_TIMEOUT } from "../../src/http/app-http-drain.js";
import {
  BuildStatus,
  UNATTESTED_BUILD,
  type StartedBuild,
} from "../../src/manifest/build-status.js";
import { SqliteDriver } from "../../src/storage/drivers.js";
import { DatabaseStorage, defineEnv, env } from "../../src/index.js";
import { assembledStorageOf } from "../../src/storage/storage-assembly.js";
import { defineStorageDriver, StorageRole } from "../../src/stores/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { NoteWorkflow } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

@Application({
  name: "facts-application",
  modelProvider: TestModelProvider,
  version: "2.1.0",
  workflows: [NoteWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(12), maxConcurrentSteps: 3 },
  deployment: { scaleToZero: true },
})
class FactsApplication {}

/** The facts of the application on a shared database whose driver has `settings`. */
async function factsWith(settings: Record<string, unknown>) {
  const driver = defineStorageDriver({
    role: StorageRole.Database,
    backend: "shared-sql",
    describes: "a shared database",
    settings: { kind: "shared-sql", ...settings },
    providers: [],
  });
  @DatabaseStorage({ driver, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
  class SharedDatabaseStorage {}
  return deployFactsOf({
    ...(await applicationOf(FactsApplication)),
    storage: assembledStorageOf(SharedDatabaseStorage),
  });
}

describe("#1617: deployFactsOf", () => {
  it("reads the name, the version, the shutdown, the step cap and scaleToZero as they are declared", async () => {
    expect(await factsWith({ poolSize: 25 })).toEqual({
      applicationName: "facts-application",
      applicationVersion: "2.1.0",
      shutdownTimeoutMs: 12_000,
      drainTimeoutMs: DEFAULT_DRAIN_TIMEOUT,
      maxConcurrentSteps: 3,
      scaleToZero: true,
      backend: "shared-sql",
      poolSize: 25,
      sqliteFile: undefined,
    });
  });

  it("the pool is the driver's poolSize, else its max, else ten; a value that is no count is not one", async () => {
    expect((await factsWith({ poolSize: 7, max: 9 })).poolSize).toBe(7);
    expect((await factsWith({ max: 9 })).poolSize).toBe(9);
    for (const poolSize of [undefined, 0, -1, 2.5, "20"])
      expect((await factsWith({ poolSize })).poolSize).toBe(10);
  });

  it("uses MongoDB's 100-connection default pool when the driver sets neither poolSize nor max", async () => {
    const driver = defineStorageDriver({
      role: StorageRole.Database,
      backend: "mongodb",
      describes: "a MongoDB database",
      settings: { kind: "mongodb" },
      providers: [],
    });
    @DatabaseStorage({ driver, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
    class MongoDatabaseStorage {}
    const facts = deployFactsOf({
      ...(await applicationOf(FactsApplication)),
      storage: assembledStorageOf(MongoDatabaseStorage),
    });
    expect(facts.poolSize).toBe(100);
  });

  it("returns undefined sqliteFile when path is neither a string nor an env ref, and handles storage without database", async () => {
    expect((await factsWith({ kind: "sqlite", path: undefined })).sqliteFile).toBeUndefined();
    expect((await factsWith({ kind: "sqlite", path: {} })).sqliteFile).toBeUndefined();
    const assembled = await applicationOf(FactsApplication);
    const facts = deployFactsOf({
      ...assembled,
      storage: { ...assembled.storage, database: undefined },
    });
    expect([facts.backend, facts.poolSize]).toEqual([undefined, 10]);
  });

  it("the wake query is of the attested build alone: another start, from another place or profile, is another build (#786)", async () => {
    const driver = defineStorageDriver({
      role: StorageRole.Database,
      backend: "shared-sql",
      describes: "a shared database",
      settings: { kind: "shared-sql" },
      providers: [],
      kedaWakeQuery: (_settings, { buildId, primaryBuildId, application }) => ({
        scaler: "postgresql",
        query: `SELECT ${String(buildId)}, ${String(primaryBuildId)}, ${String(application)}`,
      }),
    });
    @DatabaseStorage({ driver, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
    class WakingStorage {}
    const assembled = {
      ...(await applicationOf(FactsApplication)),
      storage: assembledStorageOf(WakingStorage),
    };
    const queriesOf = (build?: StartedBuild) => {
      const { buildId, wakeQuery, wholeWakeQuery } = deployFactsOf(assembled, { build });
      return [buildId, wakeQuery?.query, wholeWakeQuery?.query];
    };
    // the schedules of this application alone, whatever the build
    const whole = `SELECT undefined, undefined, ${assembled.name}`;

    expect(queriesOf()).toEqual([undefined, whole, whole]);
    expect(queriesOf({ status: BuildStatus.Attested, buildId: "build-7" })).toEqual([
      "build-7",
      `SELECT undefined, build-7, ${assembled.name}`,
      whole,
    ]);
    expect(queriesOf(UNATTESTED_BUILD)).toEqual([undefined, whole, whole]);
    const overridden = { status: BuildStatus.Overridden, reason: "a drill" };
    expect(queriesOf(overridden)).toEqual([undefined, whole, whole]);
  });

  it("an application with no database storage has no backend", async () => {
    const facts = deployFactsOf(await applicationOf(FactsApplication));

    expect([facts.backend, facts.poolSize]).toEqual([undefined, 10]);
  });
});

describe("#1617: the facts of the HTTP drain and of a SQLite file", () => {
  const databaseEnv = defineEnv({ path: env("ORDERS_DB") });
  const fileOf = async (driver: ReturnType<typeof SqliteDriver>) => {
    @DatabaseStorage({ driver, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
    class FileDatabaseStorage {}
    const assembled = await applicationOf(FactsApplication);
    return deployFactsOf({ ...assembled, storage: assembledStorageOf(FileDatabaseStorage) })
      .sqliteFile;
  };

  it("the drain is the adapter's default unless the host's own is told", async () => {
    const assembled = await applicationOf(FactsApplication);

    expect(deployFactsOf(assembled).drainTimeoutMs).toBe(DEFAULT_DRAIN_TIMEOUT);
    expect(deployFactsOf(assembled, { drainTimeout: seconds(3) }).drainTimeoutMs).toBe(3_000);
  });

  it("the file is the path of the source, the variable that names it, or a temporary one, which is not made", async () => {
    expect(await fileOf(SqliteDriver({ path: "/data/a.db" }))).toEqual({ path: "/data/a.db" });
    expect(await fileOf(SqliteDriver({ path: databaseEnv.path }))).toEqual({
      variable: "ORDERS_DB",
    });
    expect(await fileOf(SqliteDriver.inMemory())).toEqual({ isTemporary: true });
  });
});
