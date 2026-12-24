import type { ApplicationOptions } from "../application/application.js";
import { subclassOf } from "../application/component-profile.js";
import { isTemporaryStorage } from "../application/isolated-storage.js";
import { depsOf } from "../components/container/container.js";
import {
  isClassProvider,
  type Class,
  type Provider,
  type ServiceEntry,
} from "../components/injection.js";
import { recordComponent } from "../components/metadata.js";
import {
  INFRASTRUCTURE_DEFAULTS,
  infrastructureContractOf,
  STORE_CONTRACTS,
} from "../infrastructure/contracts.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { InMemoryFileRepository } from "../infrastructure/in-memory-file.repository.js";
import {
  assembledStorageOf,
  declaredOf,
  storageProvidersOf,
  type AssembledStorage,
} from "../storage/storage-assembly.js";
import { defineStorageDriver, StorageRole } from "../storage/storage-driver.js";

/**
 * The stores of an application under test (#1625): each one it lists is taken out before anything is assembled or
 * constructed, found by the contract it extends and never by a list of names, so each contract is its built-in in-memory
 * default over the rows of the one test. `testWith` replaces the stores alone; a proof with no test, all of the
 * infrastructure (`detached-application.ts`).
 */

const isClass = (value: unknown): value is Class => typeof value === "function";

/** The stores the framework itself has in memory: one that is listed is as good as the default. */
const BUILT_IN: ReadonlySet<unknown> = new Set([
  ...INFRASTRUCTURE_DEFAULTS.values(),
  InMemoryFileRepository,
]);

/** The infrastructure contract a listed provider stands for: its class, the class or the value behind its token, or the token. */
export function contractOfProvider(provider: Provider | ServiceEntry): Class | undefined {
  if (isClass(provider)) return infrastructureContractOf(provider);
  const given: unknown = isClassProvider(provider) ? provider.useClass : provider.useValue;
  const contracts = [...INFRASTRUCTURE_DEFAULTS.keys()];
  return (
    (isClass(provider.provide) ? infrastructureContractOf(provider.provide) : undefined) ??
    (isClass(given)
      ? infrastructureContractOf(given)
      : contracts.find((contract) => given instanceof contract))
  );
}

/** Whether a listed provider is a store that a test's own takes the place of. */
export function isListedStore(provider: Provider | ServiceEntry): boolean {
  const contract = contractOfProvider(provider);
  return contract !== undefined && STORE_CONTRACTS.includes(contract) && !BUILT_IN.has(provider);
}

/** Every class `classes` are constructed with, their dependencies' too, but for those in `except`. */
export function reachedBy(
  classes: readonly Class[],
  except: Pick<ReadonlySet<unknown>, "has"> = new Set(),
): ReadonlySet<Class> {
  const reached = new Set<Class>();
  const visit = (cls: Class): void => {
    for (const dep of depsOf(cls))
      if (isClass(dep) && !reached.has(dep) && !except.has(dep)) {
        reached.add(dep);
        visit(dep);
      }
  };
  classes.forEach(visit);
  return reached;
}

/** `listed` without the providers `isRemoved` finds, and without the classes only they are constructed with (a connection). */
export function withoutProviders<TEntry extends Provider | ServiceEntry>(
  listed: readonly TEntry[],
  isRemoved: (provider: Provider | ServiceEntry) => boolean,
): readonly TEntry[] {
  const removed = listed.filter(isRemoved);
  if (removed.length === 0) return listed;
  const needed = reachedBy(removed.flatMap((one) => (isClass(one) ? [one] : [])));
  // a class another component needs is still created for it: a decorated class needs no listing
  return listed.filter((one) => !removed.includes(one) && !(isClass(one) && needed.has(one)));
}

/** The database storage with its rows in memory: its name, its TTLs and its keys are the application's own. */
function inMemoryTwinOf({ cls, meta }: NonNullable<AssembledStorage["database"]>): Class {
  const twin = subclassOf(cls);
  const driver = defineStorageDriver({
    role: StorageRole.Database,
    backend: "in-memory",
    describes: "in memory, for a test",
    settings: { kind: "in-memory" },
    // none listed: the container's built-in in-memory defaults
    providers: [],
  });
  recordComponent(twin, { kind: "database-storage", meta: { ...meta, driver } });
  return twin;
}

/** What the options become, and the classes of the listed storage that are in no container now. */
export interface ReplacedStores {
  readonly options: ApplicationOptions;
  readonly gone: ReadonlySet<Class>;
}

/** The listed components of a `storage` to take out; none when one of them is not decorated for its role, which the storage rules name. */
function listedStorageOf(storage: ApplicationOptions["storage"]): AssembledStorage {
  const given = declaredOf(storage);
  const listed = assembledStorageOf(storage) ?? {};
  const isWellFormed = (["database", "cluster", "objects"] as const).every(
    (role) => given[role] === undefined || listed[role] !== undefined,
  );
  if (!isWellFormed) return {};
  // the temporary file of a test's isolated children is nobody's: it stays
  const isOwn = listed.database !== undefined && isTemporaryStorage(listed.database.cls);
  const { database, ...others } = listed;
  return isOwn || database === undefined ? others : { ...others, database };
}

/** The `storage` with none of the `listed` components: the database's twin in memory, no cluster, no objects. */
function storageWithout(
  storage: ApplicationOptions["storage"],
  listed: AssembledStorage,
): ApplicationOptions["storage"] {
  if (listed.database !== undefined) return inMemoryTwinOf(listed.database);
  const { database } = declaredOf(storage);
  return isClass(database) ? database : undefined;
}

/** The options with a store in memory in the place of each listed one; the options themselves when they list none. */
export function withInMemoryStores(
  options: ApplicationOptions,
  isStorageKept = false,
): ReplacedStores {
  const { storage, providers = [], services = [] } = options;
  const listed = isStorageKept ? {} : listedStorageOf(storage);
  const hasListedStorage = Object.keys(listed).length > 0;
  const stores = [...providers, ...services].filter(isListedStore);
  if (!hasListedStorage && stores.length === 0) return { options, gone: new Set() };
  const hadFiles =
    listed.objects !== undefined ||
    stores.some((one) => contractOfProvider(one) === FileRepository);
  return {
    options: {
      ...options,
      storage: hasListedStorage ? storageWithout(storage, listed) : storage,
      providers: [
        ...withoutProviders(providers, isListedStore),
        ...(hadFiles ? [InMemoryFileRepository] : []),
      ],
      services: withoutProviders(services, isListedStore),
    },
    gone: storageProvidersOf(listed).owned,
  };
}
