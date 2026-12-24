import { applicationDeclarationOf } from "../../src/application/application.js";
import { isTemporaryStorage } from "../../src/application/isolated-storage.js";
import {
  tokenName,
  type Class,
  type Provider,
  type ServiceEntry,
} from "../../src/components/injection.js";
import { isListedStore } from "../../src/testing/in-memory-stores.js";
import { assembledStorageOf, driverOf } from "../../src/storage/storage-assembly.js";
import { StorageRole } from "../../src/storage/storage-driver.js";

/** The rule of the setup file `named-storage.ts` (#1625), apart from it so that its test applies it to nothing but its own cases. */

const nameOf = (provider: Provider | ServiceEntry): string =>
  typeof provider === "function" ? provider.name : tokenName(provider.provide);

/** The stores `@Application` lists that a test replaces: not the framework's own in memory, nor a test's temporary file. */
export function replacedStoresOf(application: Class): readonly string[] {
  const options = applicationDeclarationOf(application)?.written;
  if (options === undefined)
    throw new Error(
      `the stores of ${application.name} cannot be read: it is no @Application, or vi.resetModules() ran before the test and this rule has a copy of the source of its own — name the stores of its testWith`,
    );
  const { database, cluster, objects } = assembledStorageOf(options.storage) ?? {};
  const components = [
    { listed: database, role: StorageRole.Database },
    { listed: cluster, role: StorageRole.Cluster },
    { listed: objects, role: StorageRole.Objects },
  ].flatMap(({ listed, role }) =>
    listed === undefined ||
    isTemporaryStorage(listed.cls) ||
    driverOf(listed.meta, role)?.backend === "in-memory"
      ? []
      : [listed.cls.name],
  );
  const stores = [...(options.providers ?? []), ...(options.services ?? [])].filter(isListedStore);
  return [...components, ...stores.map(nameOf)];
}

/** Refuses a `testWith`, made at `call`, that replaces the stores its application lists and does not say so. */
export function assertStorageNamed(application: Class, options: object, call: string): void {
  if ("storage" in options) return;
  const replaced = replacedStoresOf(application);
  if (replaced.length === 0) return;
  throw new Error(
    `testWith(${application.name}) at ${call} does not say which stores it runs on: the application lists ${replaced.join(", ")}, and testWith replaces them with ones in memory. Write storage: "listed" to run on the listed ones, or ...IN_MEMORY_STORES (tests/helpers/in-memory-stores.ts) when memory is meant`,
  );
}
