/**
 * #1619: a command that opens an application's stores without starting it (`agboss db …`, `executions …`, `doctor`, `rag index`)
 * reads what an instance would: the secrets a cloud store holds and the selected profile's `configureEnv`, never a stale
 * variable of the operator's shell in their place.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { withApplicationEnv } from "../../src/application/application-env.js";
import { applicationOf } from "../../src/application/assemble.js";
import { openExecutionHistory } from "../../src/application/execution-history-store.js";
import { openExecutionStream } from "../../src/application/execution-stream-open.js";
import type { SecretSourceProvider } from "../../src/environments/secret-runtime.js";
import { Secret } from "../../src/environments/secret.js";
import {
  configureEnv,
  configureSecrets,
  DatabaseStorage,
  defineEnv,
  env,
  secret,
  SqliteDriver,
} from "../../src/index.js";
import { defineStorageDriver, StorageRole } from "../../src/storage/storage-driver.js";
import { inspectedDatabaseOf, migratedDatabaseOf } from "../../src/storage/storage-migrate.js";
import { hours, seconds } from "../../src/units/index.js";
import { BookOrderWorkflow } from "../app/fixtures/rotation/rotation.application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

const keys = defineEnv({ url: secret("OFFLINE_DB_URL"), idem: secret("OFFLINE_IDEMPOTENCY") });
const place = defineEnv({ path: env("OFFLINE_SQLITE_PATH") });
const opened: string[] = [];
const store = { asked: 0, isDown: false };
const own: SecretSourceProvider = {
  kind: "own",
  describes: "own store",
  resolve: ({ secretId }) => {
    store.asked += 1;
    return store.isDown
      ? Promise.reject(new Error("down"))
      : Promise.resolve({ value: `store:${secretId}` });
  },
};
const urlOf = (settings: { readonly url?: unknown }): string =>
  settings.url instanceof Secret ? settings.url.reveal() : String(settings.url);

@DatabaseStorage({
  name: "offline-storage",
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  idempotencySecret: keys.idem,
  driver: defineStorageDriver<StorageRole.Database>({
    role: StorageRole.Database,
    backend: "fake",
    describes: "fake",
    settings: { kind: "fake", url: keys.url },
    providers: [],
    inspectSchema: (settings: { url?: unknown }) => {
      opened.push(urlOf(settings));
      return Promise.resolve(undefined);
    },
    migrate: (settings: { url?: unknown }) => {
      opened.push(urlOf(settings));
      return Promise.resolve({ applied: [] });
    },
  } as never),
})
class OfflineStorage {}

@Application({
  name: "offline-application",
  version: "1.0.0",
  workflows: [BookOrderWorkflow],
  budgets: TEST_BUDGETS,
  storage: OfflineStorage,
  secrets: [configureSecrets(keys, own, { url: "prod/db" }, { refreshInterval: seconds(60) })],
})
class OfflineApplication {}

const folder = mkdtempSync(join(tmpdir(), "agboss-offline-"));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

@DatabaseStorage({
  name: "offline-sqlite-storage",
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  idempotencySecret: keys.idem,
  driver: SqliteDriver({ path: place.path }),
})
class OfflineSqliteStorage {}

@Application({
  name: "offline-sqlite-application",
  version: "1.0.0",
  workflows: [BookOrderWorkflow],
  budgets: TEST_BUDGETS,
  storage: OfflineSqliteStorage,
  secrets: [
    configureSecrets(keys, own, { idem: { secretId: "prod/idem", version: "2026-12-01" } }),
  ],
})
class OfflineSqliteApplication {}

const STALE = { OFFLINE_DB_URL: "postgres://STALE", OFFLINE_IDEMPOTENCY: "idempotency" };
beforeEach(() => {
  opened.length = 0;
  store.asked = 0;
  store.isDown = false;
});

describe("#1619: the environment of a command that opens the stores", () => {
  it("db status and db migrate open the database the store names, whatever the process holds", async () => {
    const app = await applicationOf(OfflineApplication, { withoutIdempotencyKeys: true });
    for (const processEnv of [STALE, {}]) {
      await withApplicationEnv(app, { processEnv }, (values) =>
        inspectedDatabaseOf(app.storage, values),
      );
      await withApplicationEnv(app, { processEnv }, (values) =>
        migratedDatabaseOf(app.storage, values, { allowLiveLeases: false }),
      );
    }
    expect(new Set(opened)).toEqual(new Set(["store:prod/db"]));
  });

  it("a store that is down fails the command: it never falls back to the variable", async () => {
    store.isDown = true;
    const app = await applicationOf(OfflineApplication, { withoutIdempotencyKeys: true });
    await expect(
      withApplicationEnv(app, { processEnv: STALE }, (values) =>
        inspectedDatabaseOf(app.storage, values),
      ),
    ).rejects.toThrow("[environment.secret-fetch-failed] url: own store");
    expect(opened).toEqual([]);
  });

  it("reads a profile's configureEnv over the process, and the failure of the work is its own", async () => {
    const app = await applicationOf(OfflineSqliteApplication, { withoutIdempotencyKeys: true });
    const profiled = { ...app, envOverrides: [configureEnv(place, { path: "from-profile" })] };
    const work = withApplicationEnv(
      profiled,
      { processEnv: { OFFLINE_SQLITE_PATH: "from-process" } },
      (values, envOf) => {
        expect(Reflect.get(envOf(place) as object, "path")).toBe("from-profile");
        expect(values.OFFLINE_IDEMPOTENCY).toBe("store:prod/idem");
        return Promise.reject(new Error("the work's"));
      },
    );
    await expect(work).rejects.toThrow("the work's");
  });

  it.each([
    ["the execution history", openExecutionHistory],
    ["the execution streams", openExecutionStream],
  ])(
    "%s: the bound secret is fetched with its variable unset, and a store that is down fails it",
    async (_what, open) => {
      const processEnv = { OFFLINE_SQLITE_PATH: join(folder, "history.db") };
      const found = await open(OfflineSqliteApplication, { processEnv });
      expect(store.asked).toBe(1);
      await found.close();

      store.isDown = true;
      await expect(open(OfflineSqliteApplication, { processEnv })).rejects.toThrow(
        "[environment.secret-fetch-failed] idem: own store",
      );
    },
  );
});
