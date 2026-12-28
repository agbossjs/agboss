/**
 * #1619 AC5 (the IAM storage half): a storage driver with an IAM `DatabaseAuthProvider` fails closed
 * when its `url` embeds a static password (`[storage.iam-url-has-password]`) or disables TLS
 * (`[storage.iam-tls-required]`) — at assembly (literal `url` and profile `configureEnv`), and at
 * start when `env(…)` / `secret(…)` resolves — never quoting the URL or password; and `agboss describe`
 * prints the IAM database auth mode.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { CloudSqlIamAuth, RdsIamAuth, RedisIamAuth } from "../../src/cloud/db-iam-auth.js";
import { MongoIamAuth } from "../../src/cloud/db-mongo-auth.js";
import type { DatabaseAuthProvider } from "../../src/cloud/db-auth-source.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { StoreError, StoreErrorKind } from "../../src/core/error-families/store-errors.js";
import { describedApplicationOf } from "../../src/describe/application.js";
import { describeAssembledApplication } from "../../src/describe/describe-application.js";
import {
  ClusterStorage,
  configureEnv,
  DatabaseStorage,
  defineEnv,
  env,
  secret,
  SqliteDriver,
} from "../../src/index.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import {
  assertIamSettings,
  iamStorageOverrideViolations,
  iamStorageViolations,
  storageIamAuthOf,
} from "../../src/storage/storage-iam-rules.js";
import { resolvedStorageOf } from "../../src/storage/storage-assembly.js";
import {
  defineStorageDriver,
  StorageRole,
  type ClusterDriver,
  type DatabaseDriver,
} from "../../src/storage/storage-driver.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { NoteWorkflow } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

const dbDriver = (options: {
  readonly backend?: string;
  readonly describes?: string;
  readonly url?: unknown;
  readonly auth?: unknown;
  readonly allowInsecureIam?: boolean;
}): DatabaseDriver =>
  defineStorageDriver({
    role: StorageRole.Database,
    backend: options.backend ?? "postgres",
    describes: options.describes ?? `${options.backend ?? "postgres"} (PG_IAM_URL)`,
    settings: {
      kind: options.backend ?? "postgres",
      ...(options.url === undefined ? {} : { url: options.url }),
      ...(options.auth === undefined ? {} : { auth: options.auth }),
      ...(options.allowInsecureIam === undefined
        ? {}
        : { allowInsecureIam: options.allowInsecureIam }),
    },
    providers: [],
    leaseStore: SqliteExecutionLeaseRepository,
  });

const clusterDriver = (options: {
  readonly url?: unknown;
  readonly auth?: unknown;
  readonly describes?: string;
}): ClusterDriver =>
  defineStorageDriver({
    role: StorageRole.Cluster,
    backend: "redis",
    describes: options.describes ?? "redis (REDIS_IAM_URL)",
    settings: {
      kind: "redis",
      ...(options.url === undefined ? {} : { url: options.url }),
      ...(options.auth === undefined ? {} : { auth: options.auth }),
    },
    providers: [],
  });

const appWith = (
  database: DatabaseDriver,
  options: {
    readonly cluster?: ClusterDriver;
  } = {},
) => {
  @DatabaseStorage({
    name: "iam-database",
    driver: database,
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
  })
  class IamDatabase {}

  @ClusterStorage({
    name: "iam-cluster",
    driver: options.cluster ?? clusterDriver({}),
  })
  class IamCluster {}

  @Application({
    name: "iam-storage-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [NoteWorkflow],
    budgets: TEST_BUDGETS,
    storage:
      options.cluster === undefined ? IamDatabase : { database: IamDatabase, cluster: IamCluster },
  })
  class IamApplication {}

  return IamApplication;
};

const violationsOf = async (application: new () => unknown): Promise<readonly string[]> => {
  try {
    await applicationOf(application, { withoutIdempotencyKeys: true });
    return [];
  } catch (error) {
    if (error instanceof ConfigError.GraphRules) return error.violations.map((one) => one.code);
    throw error;
  }
};

const violationMessagesOf = async (application: new () => unknown): Promise<string> => {
  try {
    await applicationOf(application, { withoutIdempotencyKeys: true });
    return "";
  } catch (error) {
    if (error instanceof ConfigError.GraphRules)
      return error.violations.map((one) => `[${one.code}] ${one.message}`).join("\n");
    throw error;
  }
};

const customAuth = (requiresTls: boolean): DatabaseAuthProvider => ({
  kind: "custom",
  describes: "custom-iam",
  requiresTls,
  parameters: {},
  secrets: {},
  createSource: () => {
    throw new Error("unused");
  },
});

describe("#1619 AC5: [storage.iam-url-has-password] at assembly", () => {
  it("refuses a literal URL with an embedded password and never quotes the password or URL", async () => {
    const url = "postgres://iam_user:super-secret-pw@db.internal:5432/app?sslmode=require";
    const app = appWith(dbDriver({ url, auth: RdsIamAuth({ region: "eu-west-1" }) }));

    const messages = await violationMessagesOf(app);
    expect(messages).toContain("[storage.iam-url-has-password]");
    expect(messages).toContain("rds-iam (aws-iam)");
    expect(messages).not.toContain("super-secret-pw");
    expect(messages).not.toContain("db.internal");
    expect(messages).not.toContain("iam_user");
  });

  it("refuses a Redis literal URL with a password (empty username)", async () => {
    const app = appWith(dbDriver({ backend: "sqlite" }), {
      cluster: clusterDriver({
        url: "rediss://:redis-pw@cache.internal:6379",
        auth: RedisIamAuth({
          cloud: "aws",
          region: "us-east-1",
          clusterName: "my-cache",
          userId: "iam-user",
        }),
      }),
    });

    const messages = await violationMessagesOf(app);
    expect(messages).toContain("[storage.iam-url-has-password]");
    expect(messages).not.toContain("redis-pw");
    expect(messages).not.toContain("cache.internal");
  });

  it("refuses a multi-host MongoDB URL with an embedded password", async () => {
    const url = "mongodb://iam_user:mongo-pw@h1:27017,h2:27017/app?tls=true";
    const app = appWith(
      dbDriver({
        backend: "mongodb",
        url,
        auth: MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" }),
      }),
    );

    const messages = await violationMessagesOf(app);
    expect(messages).toContain("[storage.iam-url-has-password]");
    expect(messages).not.toContain("mongo-pw");
    expect(messages).not.toContain("h1:27017");
  });

  it("refuses an embedded password even when auth.requiresTls is false", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://iam_user:pw@db.internal:5432/app?sslmode=disable",
        auth: customAuth(false),
      }),
    );

    expect(await violationsOf(app)).toEqual(["storage.iam-url-has-password"]);
  });

  it("allows a clean passwordless URL with IAM auth", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://iam_user@db.internal:5432/app?sslmode=require",
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );

    expect(await violationsOf(app)).toEqual([]);
  });

  it("allows a passworded URL when no auth provider is set", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://user:pw@db.internal:5432/app?sslmode=disable",
      }),
    );

    expect(await violationsOf(app)).toEqual([]);
  });

  it("ignores non-auth objects in driver.settings", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://user:pw@db.internal:5432/app?sslmode=disable",
        auth: { kind: "password", describes: "static" },
      }),
    );

    expect(await violationsOf(app)).toEqual([]);

    expect(storageIamAuthOf({ auth: null })).toBeUndefined();
    expect(
      storageIamAuthOf({
        auth: { kind: 123, describes: "x", requiresTls: true, createSource: () => undefined },
      }),
    ).toBeUndefined();
    expect(
      storageIamAuthOf({
        auth: { kind: "x", describes: 123, requiresTls: true, createSource: () => undefined },
      }),
    ).toBeUndefined();
    expect(
      storageIamAuthOf({
        auth: { kind: "x", describes: "x", requiresTls: "yes", createSource: () => undefined },
      }),
    ).toBeUndefined();
    expect(
      storageIamAuthOf({
        auth: { kind: "x", describes: "x", requiresTls: true, createSource: "no" },
      }),
    ).toBeUndefined();
  });

  it("handles multi-host MongoDB URLs without query strings, with fragments, without userinfo, and with non-empty/empty passwords", async () => {
    const mongoAuth = MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" });
    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://iam_user:mongo-pw@h1:27017,h2:27017/app",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual(["storage.iam-url-has-password"]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://iam_user:mongo-pw@h1:27017,h2:27017/app?tls=true#fragment",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual(["storage.iam-url-has-password"]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://h1:27017,h2:27017/app",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual([]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://iam_user@h1:27017,h2:27017/app",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual([]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://iam_user:@h1:27017,h2:27017/app",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual([]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://:pw@h1:27017,h2:27017/app",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual(["storage.iam-url-has-password"]);

    // unparseable URL is ignored without throwing
    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "not a url",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual([]);

    // kills MULTI_HOST_MONGO mutants: leading anchor (^), trailing anchor ($), optional path (?:...)?
    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "prefix mongodb://iam_user:mongo-pw@h1:27017,h2:27017/app",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual([]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://iam_user:mongo-pw@h1:27017,h2:27017/app#fragment\ntrailing",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual([]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://iam_user:mongo-pw@h1:27017,h2:27017",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual(["storage.iam-url-has-password"]);

    expect(
      await violationsOf(
        appWith(
          dbDriver({
            backend: "mongodb",
            url: "mongodb://iam_user:mongo-pw@h1:27017,h2:27017?tls=true",
            auth: mongoAuth,
          }),
        ),
      ),
    ).toEqual(["storage.iam-url-has-password"]);
  });

  it("ignores non-string url objects and reports application node on violations", async () => {
    const app = appWith(
      dbDriver({
        url: { toString: () => "postgres://u:pw@db.internal:5432/app?sslmode=disable" },
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );
    expect(await violationsOf(app)).toEqual([]);

    const bad = appWith(
      dbDriver({
        url: "postgres://u:pw@db.internal:5432/app?sslmode=require",
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );
    const assembled = await applicationOf(app, { withoutIdempotencyKeys: true });
    if (assembled.storage === undefined) throw new Error("expected storage");
    expect(iamStorageViolations(assembled.name, assembled.storage)).toEqual([]);
    try {
      await applicationOf(bad, { withoutIdempotencyKeys: true });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError.GraphRules);
      if (error instanceof ConfigError.GraphRules)
        expect(error.violations[0]?.nodes).toEqual(["iam-storage-application"]);
    }
  });

  it("does not fail when url is an empty-password userinfo (postgres://u:@host/db)", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://iam_user:@db.internal:5432/app?sslmode=require",
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );

    expect(await violationsOf(app)).toEqual([]);
  });
});

describe("#1619 AC5: [storage.iam-tls-required] at assembly", () => {
  it.each([
    ["postgres sslmode=disable", "postgres://iam_user@db.internal:5432/app?sslmode=disable"],
    ["postgres SSLMODE=DISABLE", "postgres://iam_user@db.internal:5432/app?SSLMODE=DISABLE"],
    ["mysql ssl=false", "mysql://iam_user@db.internal:3306/app?ssl=false"],
    ["mysql ssl=0", "mysql://iam_user@db.internal:3306/app?ssl=0"],
    ["mysql ssl=FALSE", "mysql://iam_user@db.internal:3306/app?ssl=FALSE"],
    ["mongodb tls=false", "mongodb://iam_user@h1:27017,h2:27017/app?tls=false"],
    ["mongodb ssl=false", "mongodb://iam_user@h1:27017,h2:27017/app?ssl=false"],
  ])("refuses %s and never quotes the URL", async (_label, url) => {
    const app = appWith(dbDriver({ url, auth: RdsIamAuth({ region: "eu-west-1" }) }));

    const messages = await violationMessagesOf(app);
    expect(messages).toContain("[storage.iam-tls-required]");
    expect(messages).toContain("requires TLS");
    expect(messages).not.toContain("db.internal");
    expect(messages).not.toContain("h1:27017");
  });

  it("allows non-TLS-disabling query parameters named other than sslmode/ssl/tls", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://iam_user@db.internal:5432/app?other=disable&flag=false&num=0",
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );

    expect(await violationsOf(app)).toEqual([]);
  });

  it("refuses plain redis:// on Redis IAM auth", async () => {
    const app = appWith(dbDriver({ backend: "sqlite" }), {
      cluster: clusterDriver({
        url: "redis://iam-user@cache.internal:6379",
        auth: RedisIamAuth({
          cloud: "aws",
          region: "us-east-1",
          clusterName: "my-cache",
          userId: "iam-user",
        }),
      }),
    });

    const messages = await violationMessagesOf(app);
    expect(messages).toContain("[storage.iam-tls-required]");
    expect(messages).not.toContain("cache.internal");
  });

  it("reports both violations when a URL has a password and disables TLS", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://iam_user:pw@db.internal:5432/app?sslmode=disable",
        auth: CloudSqlIamAuth(),
      }),
    );

    expect(await violationsOf(app)).toEqual([
      "storage.iam-url-has-password",
      "storage.iam-tls-required",
    ]);
  });

  it("allows rediss:// and TLS-enabled postgres/mysql/mongodb URLs", async () => {
    const pgApp = appWith(
      dbDriver({
        url: "postgres://iam_user@db.internal:5432/app?sslmode=verify-full",
        auth: CloudSqlIamAuth(),
      }),
      {
        cluster: clusterDriver({
          url: "rediss://iam-user@cache.internal:6379",
          auth: RedisIamAuth({ cloud: "gcp" }),
        }),
      },
    );
    expect(await violationsOf(pgApp)).toEqual([]);

    const mysqlApp = appWith(
      dbDriver({
        backend: "mysql",
        url: 'mysql://iam_user@db.internal:3306/app?ssl={"rejectUnauthorized":true}',
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );
    expect(await violationsOf(mysqlApp)).toEqual([]);
  });

  it("ignores allowInsecureIam on public driver settings", async () => {
    const app = appWith(
      dbDriver({
        url: "postgres://iam_user@db.internal:5432/app?sslmode=disable",
        auth: RdsIamAuth({ region: "eu-west-1" }),
        allowInsecureIam: true,
      }),
    );

    expect(await violationsOf(app)).toEqual(["storage.iam-tls-required"]);
  });

  it("defers env(...) and secret(...) URLs at assembly when no override sets them", async () => {
    const app = appWith(
      dbDriver({
        url: env("TEST_PG_IAM_URL"),
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
      {
        cluster: clusterDriver({
          url: secret("TEST_REDIS_IAM_URL"),
          auth: RedisIamAuth({ cloud: "gcp" }),
        }),
      },
    );

    expect(await violationsOf(app)).toEqual([]);
  });
});

describe("#1619 AC5: IAM URL rules on resolved env/secret URLs at startup", () => {
  it("fails resolvedStorageOf with StoreError.SettingsInvalid when env(...) URL has a password", async () => {
    const app = appWith(
      dbDriver({
        url: env("TEST_PG_IAM_URL"),
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );
    const assembled = await applicationOf(app, { withoutIdempotencyKeys: true });

    let caught: unknown;
    try {
      resolvedStorageOf(assembled.storage, {
        TEST_PG_IAM_URL: "postgres://iam_user:top-secret@db.internal:5432/app?sslmode=require",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(StoreError.SettingsInvalid);
    expect((caught as StoreError.SettingsInvalid).kind).toBe(StoreErrorKind.SettingsInvalid);
    expect((caught as Error).message).toContain("[storage.iam-url-has-password]");
    expect((caught as Error).message).not.toContain("top-secret");
    expect((caught as Error).message).not.toContain("db.internal");
  });

  it("fails resolvedStorageOf when secret(...) URL disables TLS", async () => {
    const app = appWith(
      dbDriver({
        url: secret("TEST_PG_IAM_SECRET_URL"),
        auth: CloudSqlIamAuth(),
      }),
    );
    const assembled = await applicationOf(app, { withoutIdempotencyKeys: true });

    let caught: unknown;
    try {
      resolvedStorageOf(assembled.storage, {
        TEST_PG_IAM_SECRET_URL: "postgres://iam_user@db.internal:5432/app?sslmode=disable",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(StoreError.SettingsInvalid);
    expect((caught as Error).message).toContain("[storage.iam-tls-required]");
    expect((caught as Error).message).not.toContain("db.internal");
  });

  it("fails resolvedStorageOf when cluster env(...) URL uses redis://", async () => {
    const app = appWith(dbDriver({ backend: "sqlite", url: undefined }), {
      cluster: clusterDriver({
        url: env("TEST_REDIS_IAM_URL"),
        auth: RedisIamAuth({ cloud: "gcp" }),
      }),
    });
    const assembled = await applicationOf(app, { withoutIdempotencyKeys: true });

    expect(() =>
      resolvedStorageOf(assembled.storage, {
        TEST_REDIS_IAM_URL: "redis://iam-user@cache.internal:6379",
      }),
    ).toThrow(/\[storage\.iam-tls-required\]/u);
  });

  it("passes resolvedStorageOf for clean TLS passwordless URLs", async () => {
    const app = appWith(
      dbDriver({
        url: env("TEST_PG_IAM_URL"),
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );
    const assembled = await applicationOf(app, { withoutIdempotencyKeys: true });

    const resolved = resolvedStorageOf(assembled.storage, {
      TEST_PG_IAM_URL: "postgres://iam_user@db.internal:5432/app?sslmode=require",
    });
    expect(resolved.database?.kind).toBe("postgres");
  });

  it("catches configureEnv profile overrides without reading process.env (later layer wins)", async () => {
    const appEnv = defineEnv({ dbUrl: env("PROFILE_PG_IAM_URL") });
    const app = appWith(
      dbDriver({
        url: appEnv.dbUrl,
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
    );
    const assembled = await applicationOf(app, { withoutIdempotencyKeys: true });

    const violations = iamStorageOverrideViolations(assembled.name, assembled.storage, [
      configureEnv(appEnv, {
        dbUrl: "postgres://iam_user:prof-pw@db.internal:5432/app?sslmode=disable",
      }),
    ]);
    expect(violations.map((one) => one.code)).toEqual([
      "storage.iam-url-has-password",
      "storage.iam-tls-required",
    ]);
    const text = violations.map((one) => one.message).join("\n");
    expect(text).not.toContain("prof-pw");
    expect(text).not.toContain("db.internal");

    // later profile layer overriding to a clean TLS passwordless URL passes
    expect(
      iamStorageOverrideViolations(assembled.name, assembled.storage, [
        configureEnv(appEnv, {
          dbUrl: "postgres://iam_user:prof-pw@db.internal:5432/app?sslmode=disable",
        }),
        configureEnv(appEnv, {
          dbUrl: "postgres://iam_user@db.internal:5432/app?sslmode=require",
        }),
      ]),
    ).toEqual([]);

    expect(violations[0]?.nodes).toEqual([assembled.name]);

    // edge cases: missing storage, empty overrides, non-auth driver, literal url, unmatched ref, non-string override
    expect(
      iamStorageOverrideViolations(assembled.name, undefined, [
        configureEnv(appEnv, { dbUrl: "postgres://u:p@h/db?sslmode=disable" }),
      ]),
    ).toEqual([]);
    expect(iamStorageOverrideViolations(assembled.name, assembled.storage, [])).toEqual([]);

    const otherEnv = defineEnv({ other: env("OTHER_PG_URL") });
    expect(
      iamStorageOverrideViolations(assembled.name, assembled.storage, [
        configureEnv(otherEnv, { other: "postgres://u:p@h/db?sslmode=disable" }),
      ]),
    ).toEqual([]);

    const noAuthApp = await applicationOf(appWith(dbDriver({ url: appEnv.dbUrl })), {
      withoutIdempotencyKeys: true,
    });
    expect(
      iamStorageOverrideViolations(noAuthApp.name, noAuthApp.storage, [
        configureEnv(appEnv, { dbUrl: "postgres://u:p@h/db?sslmode=disable" }),
      ]),
    ).toEqual([]);

    const literalUrlApp = await applicationOf(
      appWith(
        dbDriver({
          url: "postgres://iam_user@db.internal:5432/app?sslmode=require",
          auth: RdsIamAuth({ region: "eu-west-1" }),
        }),
      ),
      { withoutIdempotencyKeys: true },
    );
    expect(
      iamStorageOverrideViolations(literalUrlApp.name, literalUrlApp.storage, [
        configureEnv(appEnv, { dbUrl: "postgres://u:p@h/db?sslmode=disable" }),
      ]),
    ).toEqual([]);

    const nonStringOverrides = [
      configureEnv(appEnv, { dbUrl: "postgres://u:p@h/db?sslmode=disable" }),
    ];
    // replace override value with a non-string by passing undefined directly via a separate contract
    const nonStringEnv = defineEnv({ dbUrl: appEnv.dbUrl });
    const nonStringLayer = configureEnv(nonStringEnv, { dbUrl: undefined });
    expect(
      iamStorageOverrideViolations(assembled.name, assembled.storage, [nonStringLayer]),
    ).toEqual([]);
    const coercingLayer = {
      contract: nonStringEnv,
      values: {
        dbUrl: { toString: () => "postgres://iam_user:pw@db.internal:5432/app?sslmode=disable" },
      },
    };
    expect(
      iamStorageOverrideViolations(
        assembled.name,
        assembled.storage,
        asFixture<Parameters<typeof iamStorageOverrideViolations>[2]>([coercingLayer]),
      ),
    ).toEqual([]);
    const cleanLiteralUrl = "postgres://iam_user@db.internal:5432/app?sslmode=require";
    const matchingStringLayer = {
      contract: { dbUrl: cleanLiteralUrl },
      values: { dbUrl: "postgres://iam_user:pw@db.internal:5432/app?sslmode=disable" },
    };
    expect(
      iamStorageOverrideViolations(
        literalUrlApp.name,
        literalUrlApp.storage,
        asFixture<Parameters<typeof iamStorageOverrideViolations>[2]>([matchingStringLayer]),
      ),
    ).toEqual([]);
    expect(nonStringOverrides).toHaveLength(1);
  });

  it("assertIamSettings ignores unresolved secrets, non-Secret objects, and undefined url, and joins multiple violations with '; '", () => {
    const auth = RdsIamAuth({ region: "eu-west-1" });
    expect(() => {
      assertIamSettings({ kind: "postgres", auth }, "db");
    }).not.toThrow();
    expect(() => {
      assertIamSettings({ kind: "postgres", auth, url: secret("UNRESOLVED_IAM_URL") }, "db");
    }).not.toThrow();
    expect(() => {
      assertIamSettings(
        {
          kind: "postgres",
          auth,
          url: { reveal: () => "postgres://iam_user:pw@db.internal:5432/app?sslmode=disable" },
        },
        "db",
      );
    }).not.toThrow();

    let caught: unknown;
    try {
      assertIamSettings(
        {
          kind: "postgres",
          auth,
          url: "postgres://iam_user:pw@db.internal:5432/app?sslmode=disable",
        },
        "db",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StoreError.SettingsInvalid);
    if (caught instanceof Error) {
      expect(caught.message).toContain("[storage.iam-url-has-password] db's driver uses IAM auth");
      expect(caught.message).toContain("; [storage.iam-tls-required] db's driver uses IAM auth");
    }
  });
});

describe("#1619 AC5: agboss describe prints IAM database auth mode", () => {
  it("appends auth.describes for database and cluster IAM drivers without duplicating it", async () => {
    const app = appWith(
      dbDriver({
        url: env("TEST_PG_IAM_URL"),
        auth: RdsIamAuth({ region: "eu-west-1" }),
      }),
      {
        cluster: clusterDriver({
          describes: "redis (REDIS_IAM_URL) · redis-iam (aws-iam)",
          url: env("TEST_REDIS_IAM_URL"),
          auth: RedisIamAuth({
            cloud: "aws",
            region: "eu-west-1",
            clusterName: "my-cache",
            userId: "iam-user",
          }),
        }),
      },
    );
    const assembled = await applicationOf(app, { withoutIdempotencyKeys: true });

    expect(describedApplicationOf(assembled).storage).toEqual([
      {
        role: "database",
        name: "iam-database",
        backend: "postgres",
        describes: "postgres (PG_IAM_URL) · rds-iam (aws-iam)",
      },
      {
        role: "cluster",
        name: "iam-cluster",
        backend: "redis",
        describes: "redis (REDIS_IAM_URL) · redis-iam (aws-iam)",
      },
    ]);

    const lines = describeAssembledApplication(assembled);
    expect(lines).toContain("  database: iam-database → postgres (PG_IAM_URL) · rds-iam (aws-iam)");
    expect(lines).toContain("  cluster: iam-cluster → redis (REDIS_IAM_URL) · redis-iam (aws-iam)");
  });

  it("leaves non-IAM storage descriptions unchanged", async () => {
    @DatabaseStorage({
      name: "plain-sqlite",
      driver: SqliteDriver.inMemory(),
      auditLogTtl: hours(1),
      ledgerEntriesTtl: hours(1),
    })
    class PlainSqlite {}

    @Application({
      name: "plain-sqlite-application",
      modelProvider: TestModelProvider,
      version: "1.0.0",
      workflows: [NoteWorkflow],
      budgets: TEST_BUDGETS,
      storage: PlainSqlite,
    })
    class PlainApplication {}

    const assembled = await applicationOf(PlainApplication, { withoutIdempotencyKeys: true });
    expect(describedApplicationOf(assembled).storage).toEqual([
      {
        role: "database",
        name: "plain-sqlite",
        backend: "sqlite",
        describes: "sqlite (a temporary file)",
      },
    ]);
  });
});
