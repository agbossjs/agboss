import type { ApplicationOptions } from "../application/application.js";
import { subclassOf } from "../application/component-profile.js";
import { isTemporaryStorage } from "../application/isolated-storage.js";
import { depsOf } from "../components/container/container.js";
import { Injectable } from "../components/decorators.js";
import {
  createdClassesOf,
  injectAsOf,
  isClassProvider,
  provide,
  recordInjectAs,
  type Class,
  type Provider,
  type ServiceEntry,
  type Token,
} from "../components/injection.js";
import { componentOf, recordComponent } from "../components/metadata.js";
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
import { ancestorsOf } from "./services.js";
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

/**
 * The infrastructure contract a listed provider stands for: its class, the class or the value behind its token, or the token.
 * Behind a token of the project's own only a store is one: a log or a clock there is what its components asked for.
 */
export function contractOfProvider(provider: Provider | ServiceEntry): Class | undefined {
  if (isClass(provider)) return infrastructureContractOf(provider);
  const given: unknown = isClassProvider(provider) ? provider.useClass : provider.useValue;
  const contracts = [...INFRASTRUCTURE_DEFAULTS.keys()];
  const own = isClass(provider.provide) ? infrastructureContractOf(provider.provide) : undefined;
  if (own !== undefined) return own;
  const contract = isClass(given)
    ? infrastructureContractOf(given)
    : contracts.find((one) => given instanceof one);
  return contract !== undefined && STORE_CONTRACTS.includes(contract) ? contract : undefined;
}

/** The contract of the store a value is, one in memory too; none = it is no store. */
export const contractOfValue = (value: unknown): Class | undefined =>
  STORE_CONTRACTS.find((one) => value instanceof one);

/** Whether a listed provider is a store that a test's own takes the place of. */
export function isListedStore(provider: Provider | ServiceEntry): boolean {
  const contract = contractOfProvider(provider);
  return contract !== undefined && STORE_CONTRACTS.includes(contract) && !BUILT_IN.has(provider);
}

/** Whether `cls` is a store by a class of its own, not the contract that a store in memory answers. */
export const isOwnStoreClass = (cls: Class): boolean =>
  isListedStore(cls) && infrastructureContractOf(cls) !== cls;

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

/** What stays of the providers that are taken out, for the component that reaches one all the same. */
export interface Leaving {
  /** The stores behind tokens of the application's own: the contract of each. */
  readonly tokens: Map<Token, Class>;
  /**
   * What is listed for a class only the stores are constructed with; none = it is no longer listed. `names` = what a
   * component may ask for it by besides its own class: the ports it serves and the classes it extends.
   */
  readonly standInFor: (cls: Class, names: readonly Class[]) => Class | undefined;
}

/** Behind a token of the project's own an empty value: the application assembles, and who reads it is refused by name. */
function behindToken(removed: Provider | ServiceEntry, { tokens }: Leaving): ServiceEntry[] {
  const contract = contractOfProvider(removed);
  if (isClass(removed) || isClass(removed.provide) || contract === undefined) return [];
  tokens.set(removed.provide, contract);
  return [provide(removed.provide, {})];
}

/** What a listed class is found by besides itself: the ports it serves and the classes it extends. */
const namesOf = (cls: Class): readonly Class[] => [...injectAsOf(cls), ...ancestorsOf(cls)];

/** `listed` without the providers `isRemoved` finds, and without the classes only they are constructed with (a connection). */
export function withoutProviders<TEntry extends Provider | ServiceEntry>(
  listed: readonly TEntry[],
  isRemoved: (provider: Provider | ServiceEntry) => boolean,
  leaving: Leaving,
): readonly (TEntry | ServiceEntry)[] {
  const removed = listed.filter(isRemoved);
  if (removed.length === 0) return listed;
  const needed = reachedBy(createdClassesOf(removed));
  return listed.flatMap((one): (TEntry | ServiceEntry)[] => {
    if (removed.includes(one)) return behindToken(one, leaving);
    if (!isClass(one) || !needed.has(one)) return [one];
    const standIn = leaving.standInFor(one, namesOf(one));
    return standIn === undefined ? [] : [standIn];
  });
}

/** Stands for what is not there in a test. */
@Injectable()
class NotInThisTest {}

/** Serves the `names` of `cls`, a connection of the stores, so that the application assembles; whoever injects one is refused. */
function absentBehind(cls: Class, names: readonly Class[]): Class {
  const absent = subclassOf(NotInThisTest);
  // it says of itself what the connection says: a port is served by nothing that says less
  const said = componentOf(cls);
  const { effect, reason } = said?.kind === "injectable" ? said.meta : {};
  recordComponent(absent, {
    kind: "injectable",
    meta: {
      deps: [],
      ...(effect === undefined ? {} : { effect }),
      ...(reason === undefined ? {} : { reason }),
    },
  });
  recordInjectAs(absent, names);
  return absent;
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
  /** What a component can still name and not get: a token or a port, by what the application serves it with. */
  readonly behind: ReadonlyMap<Token, Class>;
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
export function withInMemoryStores(options: ApplicationOptions): ReplacedStores {
  const { storage, providers = [], services = [] } = options;
  const listed = listedStorageOf(storage);
  const hasListedStorage = Object.keys(listed).length > 0;
  const stores = [...providers, ...services].filter(isListedStore);
  if (!hasListedStorage && stores.length === 0)
    return { options, gone: new Set(), behind: new Map() };
  const hadFiles =
    listed.objects !== undefined ||
    stores.some((one) => contractOfProvider(one) === FileRepository);
  const behind = new Map<Token, Class>();
  const leaving: Leaving = {
    tokens: behind,
    standInFor: (cls, names) => {
      // a class another component injects is still created for it: a decorated class needs no listing, unless by another name
      if (names.length === 0) return undefined;
      // a clock or a log of the application's that a store is constructed with: no store, it stays
      if (infrastructureContractOf(cls) !== undefined) return cls;
      for (const name of names) behind.set(name, cls);
      return absentBehind(cls, names);
    },
  };
  return {
    options: {
      ...options,
      storage: hasListedStorage ? storageWithout(storage, listed) : storage,
      providers: [
        ...withoutProviders(providers, isListedStore, leaving),
        ...(hadFiles ? [InMemoryFileRepository] : []),
      ],
      services: withoutProviders(services, isListedStore, leaving),
    },
    gone: storageProvidersOf(listed).owned,
    behind,
  };
}
