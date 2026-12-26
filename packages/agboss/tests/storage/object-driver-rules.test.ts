/**
 * #1400 AC4: an object driver that keeps its files in the application's own database (`needsDatabaseBackend`) is
 * `[storage.object-driver-needs-database]` beside a database of another backend; the shared stores of a database
 * — and a bucket — lift `[a2a.file-store-not-shared]` above 256 KB, a driver of one host does not.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import {
  referencedVariablesOf,
  unsetVariablesOf,
} from "../../src/application/referenced-variables.js";
import { AwsAuth } from "../../src/cloud/auth-descriptors.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import {
  DatabaseStorage,
  InMemoryDatabaseStorage,
  InMemoryObjectDriver,
  ObjectStorage,
  S3Driver,
  SqliteDriver,
} from "../../src/index.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { defineStorageDriver, StorageRole, type ObjectDriver } from "../../src/stores/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { NoteWorkflow } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

/** What a store package's `PostgresObjectDriver(options)` is to the core: files in a Postgres database. */
const objectDriverOf = (backend: string, needsDatabaseBackend?: string): ObjectDriver =>
  defineStorageDriver({
    role: StorageRole.Objects,
    backend,
    describes: `${backend} objects`,
    settings: { kind: backend },
    providers: [InMemoryFileRepository],
    ...(needsDatabaseBackend === undefined ? {} : { needsDatabaseBackend }),
  });

const violationsOf = async (application: new () => unknown): Promise<readonly string[]> => {
  try {
    await applicationOf(application);
    return [];
  } catch (error) {
    if (error instanceof ConfigError.GraphRules) return error.violations.map((one) => one.code);
    throw error;
  }
};

/** An application on `database` and `objects`, as its `@Application({ storage })` names them. */
function appOn(database: unknown, objects: ObjectDriver) {
  @ObjectStorage({ driver: objects })
  class Objects {}

  @Application({
    name: "object-driver-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [NoteWorkflow],
    budgets: TEST_BUDGETS,
    storage: { database: database as never, objects: Objects },
  })
  class ObjectDriverApplication {}
  return ObjectDriverApplication;
}

@DatabaseStorage({
  driver: SqliteDriver.inMemory(),
  auditLogTtl: days(90),
  ledgerEntriesTtl: days(30),
})
class SqliteStorage {}

describe("#1400: [storage.object-driver-needs-database]", () => {
  it("a driver over the database's pool beside another backend is refused", async () => {
    expect(
      await violationsOf(appOn(SqliteStorage, objectDriverOf("postgres", "postgres"))),
    ).toEqual(["storage.object-driver-needs-database"]);
  });

  it("names the two backends and no setting of either", async () => {
    try {
      await applicationOf(appOn(SqliteStorage, objectDriverOf("postgres", "postgres")));
      expect.unreachable("the application assembled");
    } catch (error) {
      const violations = error instanceof ConfigError.GraphRules ? error.violations : [];
      expect(violations).toHaveLength(1);
      expect(violations[0]?.nodes).toEqual(["object-driver-application"]);
      const text = JSON.stringify(violations);
      expect(text).toContain("postgres database");
      expect(text).toContain("is sqlite");
    }
  });

  it("does not emit object-driver-needs-database when the database has no driver", async () => {
    @DatabaseStorage({
      driver: { notADriver: true } as never,
      auditLogTtl: days(90),
      ledgerEntriesTtl: days(30),
    })
    class InvalidDatabase {}

    const codes = await violationsOf(
      appOn(InvalidDatabase, objectDriverOf("postgres", "postgres")),
    );
    expect(codes).not.toContain("storage.object-driver-needs-database");
    expect(codes).toContain("storage.driver-invalid");
  });

  it("does not emit object-driver-needs-database when no database is set", async () => {
    const codes = await violationsOf(appOn(undefined, objectDriverOf("postgres", "postgres")));
    expect(codes).not.toContain("storage.object-driver-needs-database");
    expect(codes).toContain("storage.database-required");
  });

  it("is also refused beside the in-memory database", async () => {
    expect(
      await violationsOf(appOn(InMemoryDatabaseStorage, objectDriverOf("mysql", "mysql"))),
    ).toEqual(["storage.object-driver-needs-database"]);
  });

  it("passes beside the database it names", async () => {
    expect(await violationsOf(appOn(SqliteStorage, objectDriverOf("postgres", "sqlite")))).toEqual(
      [],
    );
  });

  it("a driver with a connection of its own, S3 and the drivers that need no database are never refused", async () => {
    for (const objects of [
      objectDriverOf("postgres"),
      S3Driver({ bucket: "files" }),
      InMemoryObjectDriver(),
    ])
      expect(await violationsOf(appOn(SqliteStorage, objects))).toEqual([]);
  });
});

describe("#1400 AC1: what agboss check asks of the environment for S3Driver", () => {
  it("AwsAuth.iam() asks for the region only: no AWS_ACCESS_KEY_ID, no AWS_SECRET_ACCESS_KEY", async () => {
    const assembled = await applicationOf(
      appOn(SqliteStorage, S3Driver({ bucket: "files", auth: AwsAuth.iam() })),
      { withoutIdempotencyKeys: true },
    );

    expect(unsetVariablesOf(assembled, {}).map((found) => found.variable)).toEqual(["AWS_REGION"]);
    expect(referencedVariablesOf(assembled).map((found) => found.variable)).toEqual(["AWS_REGION"]);
  });

  it("without auth it asks for both keys, as before; a session token is optional", async () => {
    const assembled = await applicationOf(appOn(SqliteStorage, S3Driver({ bucket: "files" })), {
      withoutIdempotencyKeys: true,
    });

    expect(unsetVariablesOf(assembled, {}).map((found) => found.variable)).toEqual([
      "AWS_REGION",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ]);
  });
});
