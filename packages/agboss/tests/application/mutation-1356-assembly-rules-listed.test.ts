/**
 * #1356 (shard `assembly-rules`): the classes an application lists for the environment's reading leave out the
 * stores its storage components provide: those read their driver's settings, not the environment (#1321).
 */
import { describe, expect, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import { listedClassesOf } from "../../src/application/application-rules.js";
import { DatabaseStorage, Injectable, SqliteDriver } from "../../src/index.js";
import { withStorageProviders } from "../../src/storage/storage-assembly.js";
import { hours } from "../../src/units/index.js";

@Injectable()
class PlainService {
  readonly fixture = true;
}

@DatabaseStorage({
  driver: SqliteDriver({ path: ":memory:" }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
class MemoryDatabaseStorage {}

describe("#1356: listedClassesOf with a storage component", () => {
  it("lists the application's own classes, not the stores its storage provides", () => {
    const given: ApplicationOptions = {
      name: "stored-application",
      version: "1.0.0",
      workflows: [],
      providers: [PlainService],
      storage: MemoryDatabaseStorage,
    };
    const merged = withStorageProviders(given);

    expect(merged.providers?.length).toBeGreaterThan(1);
    expect(listedClassesOf(merged)).toEqual([PlainService]);
    expect(listedClassesOf({ ...given, storage: undefined, providers: merged.providers })).toEqual(
      merged.providers,
    );
  });
});
