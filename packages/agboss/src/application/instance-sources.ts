import { lazyLoad, StoreClock, StoreTimeSource, type Clock } from "../infrastructure/clock.js";
import { STORE_CONTRACTS } from "../infrastructure/contracts.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { SQLITE_STORES } from "../storage/drivers.js";
import { InMemoryDatabaseStorage } from "../storage/in-memory-storage.js";
import { openedSettings } from "../storage/settings.js";
import { resolvedStorageOf } from "../storage/storage-assembly.js";
import type { ApplicationContainerSources } from "./application-container.js";
import type { AssembledApplication } from "./assemble.js";
import { ImplementationReason, implementationsOf } from "./implementations.js";
import type { InstanceSeams } from "./instance-seams.js";

const DATABASE_STORE_CONTRACTS: ReadonlySet<unknown> = new Set(
  STORE_CONTRACTS.filter((contract) => contract !== FileRepository),
);

/**
 * Whether `assembled` uses the built-in in-memory database stores (#998): no `@ClusterStorage`, no
 * `@DatabaseStorage` other than `undefined` or `InMemoryDatabaseStorage`, and no listed implementation
 * of a database store contract in `@Application({ providers })`.
 */
function usesDefaultInMemoryStores(assembled: AssembledApplication): boolean {
  if (assembled.storage?.cluster !== undefined) return false;
  const database = assembled.storage?.database;
  if (database !== undefined && database.cls !== InMemoryDatabaseStorage) return false;
  const choices = implementationsOf(assembled.providers);
  return choices.every(
    (choice) =>
      !DATABASE_STORE_CONTRACTS.has(choice.contract) ||
      choice.reason === ImplementationReason.Default,
  );
}

/** What the instance's container is built from besides the seams: modules, clock, contexts, storage. */
export const sourcesOf = (
  assembled: AssembledApplication,
  parts: {
    readonly clock: Clock;
    readonly contexts: RuntimeContexts;
    readonly seams: InstanceSeams;
    readonly processEnv: NodeJS.ProcessEnv;
  },
): ApplicationContainerSources => {
  const resolved = resolvedStorageOf(assembled.storage, parts.processEnv);
  const { cliSqlitePath } = parts.seams;
  const usesCliSqlite = cliSqlitePath !== undefined && usesDefaultInMemoryStores(assembled);
  if (usesCliSqlite) parts.seams.cliSqlitePrepare?.();
  return {
    modules: usesCliSqlite
      ? [
          {
            owner: assembled.name,
            declaredIn: "@Application",
            providers: SQLITE_STORES,
          },
          ...assembled.modules,
        ]
      : assembled.modules,
    clock: parts.clock,
    contexts: parts.contexts,
    idGenerator: parts.seams.idGenerator,
    storage: usesCliSqlite
      ? { ...resolved, database: openedSettings({ kind: "sqlite", path: cliSqlitePath }) }
      : resolved,
    componentOptions: assembled.componentOptions,
  };
};

/**
 * Waits, before the container opens a SQLite file, for an older build's leases in it to lapse (ADR-0044): the open itself is
 * synchronous and cannot wait. Loaded for an application on SQLite only.
 */
export async function oldLeasesLapsed({
  storage,
  clock,
  storeClock = new StoreClock(StoreTimeSource.Database, clock),
}: Pick<ApplicationContainerSources, "storage" | "clock" | "storeClock">): Promise<void> {
  const database = storage?.database;
  if (database?.kind !== "sqlite") return;
  const { sqliteLeasesLapsed } = await lazyLoad(
    import("../infrastructure/sqlite/sqlite-lease-wait.js"),
  );
  await sqliteLeasesLapsed(database, { clock, storeClock });
}
