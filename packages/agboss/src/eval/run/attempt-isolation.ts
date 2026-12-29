import { Clock, IdGenerator } from "../../infrastructure/clock.js";
import { Logger } from "../../infrastructure/logger.js";
import { infrastructureContractOf } from "../../infrastructure/contracts.js";
import type { Class, Provider } from "../../components/injection.js";
import type { ProviderModule } from "../../components/container/registrations.js";
import type { AssembledApplication } from "../../application/assemble.js";
import {
  buildApplication,
  type BuildApplicationOptions,
  type BuiltApplication,
  type BuiltApplicationChange,
} from "../../application/create-app.js";
import { applicationOf } from "../../application/assemble.js";
import { SequentialIdGenerator } from "../../testing/id-generator.js";
import { VirtualClock } from "../../testing/clock.js";
import type { AttemptTime } from "./attempt-time.js";
import { InMemoryDatabase } from "../../infrastructure/in-memory-database.js";
import { targetOf } from "../../app/store-call-bound.js";
import { InMemoryDatabaseStorage } from "../../storage/in-memory-storage.js";
import { InMemoryObjectDriver } from "../../storage/drivers.js";
import {
  classOf,
  storageProvidersOf,
  type AssembledStorage,
} from "../../storage/storage-assembly.js";
import { databaseStorageOf } from "../../storage/storage-decorators.js";
import type { ContainerOptions } from "../../components/container/container.js";
import { idleMcpConnect } from "./idle-mcp.js";
import type { BuildOptions } from "../../app/app-deps.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import {
  guardedContainer,
  refuseSuiteStores,
  withoutListedStores,
  type TakenOut,
} from "./listed-stores.js";

/**
 * The isolated attempt (#884): what a case's run (and each variant's) runs on in place of the
 * application's durable stores. Every framework store — the ledger, the history, the leases, the
 * pauses and checkpoints, the fenced effects, the child queue, the audit log, the A2A rows — is a
 * fresh in-memory one of the attempt's own, and the files of an `@ObjectStorage` are a fresh
 * `InMemoryObjectDriver`; the same for the stores listed in `providers` (`listed-stores.ts`): sequential ids never collide across `1..k`, a `$2` day budget never trips
 * across cases, a run never writes a row to the production history, and a suite on a PostgreSQL or
 * MongoDB application needs no database. The provider rate limits are the one exception: they are
 * the suite's (`sharedRateLimitsOf`), shared by every attempt on the same wall time, so a suite never
 * multiplies a provider's upstream quota.
 *
 * An attempt has a virtual worker of its own (`InstanceSeams.virtualWorker`): a second worker, claiming as
 * another instance, runs the `OtherWorker` and `IsolatedWorker` children of the attempt in place — nothing
 * is forked — and the attempt's wake-up hints (`remoteChildSignals`) are its own (`withAttemptApp`), so
 * with `--concurrency` above 1 a child queued in one attempt never wakes another's workers.
 *
 * What an attempt meets outside its stores — tools, actions, MCP servers, A2A agents, channels, the network — is
 * `attempt-boundaries.ts`.
 *
 * TODO #1884: `fileFrom` fixtures for the object driver.
 */

/** The contracts of the infrastructure that are not stores of rows: they stay as the application listed them. */
const NOT_STORES: ReadonlySet<Class> = new Set<Class>([Clock, IdGenerator, Logger]);

const isStoreProvider = (provider: Provider, owned: ReadonlySet<Class>): boolean => {
  const cls = classOf(provider);
  if (cls === undefined || !owned.has(cls)) return false;
  const contract = infrastructureContractOf(cls);
  // a connection a user's own service injects is no store: it stays and connects only when asked for
  return contract === undefined ? isExecutionIdStore(provider) : !NOT_STORES.has(contract);
};

/** The lease store's execution ids, provided under a token of its own beside the stores. */
const isExecutionIdStore = (provider: Provider): boolean =>
  typeof provider === "object" && "provide" in provider && classOf(provider) !== undefined;

/** The storage components of an application as an attempt has them: its database and its files in memory, no cluster. */
function isolatedStorageOf(storage: AssembledStorage): AssembledStorage {
  const database = storage.database;
  const memory = databaseStorageOf(InMemoryDatabaseStorage);
  const objects = storage.objects;
  return {
    ...(database === undefined || memory === undefined
      ? {}
      : { database: { cls: database.cls, meta: { ...database.meta, driver: memory.driver } } }),
    ...(objects === undefined
      ? {}
      : {
          objects: { cls: objects.cls, meta: { ...objects.meta, driver: InMemoryObjectDriver() } },
        }),
  };
}

/** The application's own module with the stores of its storage components replaced by the in-memory ones. */
function moduleOf(
  found: ProviderModule,
  storage: { readonly owned: ReadonlySet<Class>; readonly replacing: readonly Provider[] },
): ProviderModule {
  if (found.declaredIn !== "@Application" || found.isLeftOut === true) return found;
  const kept = found.providers.filter((provider) => !isStoreProvider(provider, storage.owned));
  return { ...found, providers: [...storage.replacing, ...kept] };
}

/** What was taken out of an assembly without listed stores: an attempt rebuilt from one is not judged again without the base's stand-ins. */
const takenOutOf = new WeakMap<AssembledApplication, TakenOut>();

/**
 * The application with its storage swapped for in-memory stores and without the stores it lists in `providers`
 * (`listed-stores.ts`, #1609), the rest as assembled — its `piiSecret` and `idempotencySecret` included, so a token or a
 * fingerprint is the production's. One that has neither is returned as it is: its stores are in memory already.
 * `EvalStoreError` when a component would still reach a store of the application's; `container` = what the caller
 * itself gives in the place of a class or a token.
 */
export function isolatedAssembledOf(
  given: AssembledApplication,
  container?: ContainerOptions,
): AssembledApplication {
  const { storage } = given;
  const owned = storage === undefined ? new Set<Class>() : storageProvidersOf(storage).owned;
  const known = takenOutOf.get(given);
  const { assembled, taken } =
    known === undefined
      ? withoutListedStores(given, owned, container)
      : { assembled: given, taken: known };
  takenOutOf.set(assembled, taken);
  if (storage === undefined) return assembled;
  const isolated = isolatedStorageOf(storage);
  const { providers: replacing } = storageProvidersOf(isolated);
  const swapped = {
    ...assembled,
    storage: isolated,
    modules: assembled.modules.map((found) => moduleOf(found, { owned, replacing })),
  };
  takenOutOf.set(swapped, taken);
  return swapped;
}

/** `options` with the container that reaches no store taken out of `isolated` (`isolatedAssembledOf`'s). */
function guardedOptionsOf<TOptions extends Pick<BuildOptions, "container">>(
  isolated: AssembledApplication,
  options: TOptions,
): TOptions {
  const taken = takenOutOf.get(isolated);
  if (taken === undefined) return options;
  return { ...options, container: guardedContainer(options.container, taken) };
}

/** Refuses a suite whose judges or `sandbox` classes would reach a store of the application's, before a case runs (#1609). */
export function refuseStoresOfSuite(given: AssembledApplication, suite: EvalSuiteMeta): void {
  const isolated = isolatedAssembledOf(given);
  const taken = takenOutOf.get(isolated);
  if (taken !== undefined) refuseSuiteStores(isolated, taken, suite);
}

/** The key tokens are made under when the application sets no `piiSecret`: fixed per suite, so a cassette's tokens read back. */
export const evalPiiKeyOf = (suite: string): string => `agboss-eval-pii-key:${suite}`;

/** The suite's rate limits, by the class that implements them: the container finds a reused instance by its class. */
const sharedRateLimitsOf = (base: BuiltApplication): ReadonlyMap<Class, unknown> => {
  const shared = targetOf(base.infrastructure.rateLimits);
  return new Map<Class, unknown>([[shared.constructor as Class, shared]]);
};

/** What an attempt pins: the business time (`given.now`) and shared id generator; none = fresh defaults. */
export interface AttemptPin {
  readonly now?: Date;
  /** The attempt's business clock and observer, when its case scripts time (#886); then `now` is its start. */
  readonly time?: AttemptTime;
  /** Shared id generator for the suite run so execution and thread ids stay unique across attempts (#884). */
  readonly idGenerator?: IdGenerator;
}

/**
 * What an attempt's instance is rebuilt with: a database of its own, the suite's rate limits and the
 * PII key of the suite. Nothing of the attempt reaches the base instance, nor the next attempt.
 */
export function attemptChangeOf(
  base: BuiltApplication,
  suite: string,
  pin: AttemptPin = {},
): BuiltApplicationChange & Required<Pick<BuiltApplicationChange, "options">> {
  const assembled = isolatedAssembledOf(base.assembled);
  return {
    assembled,
    options: (own) => guardedOptionsOf(assembled, own),
    seams: {
      database: new InMemoryDatabase(),
      registersBuild: true,
      quiet: true,
      piiTestKey: evalPiiKeyOf(suite),
      // a worker of another instance inside the attempt: an OtherWorker or IsolatedWorker child is run in place
      virtualWorker: true,
      // ids unique across every attempt of the suite run (#884, decision 146)
      idGenerator: pin.idGenerator ?? new SequentialIdGenerator(),
      // the business time pinned (a pause's deadline, a budget's day, a memory's ttl); the runtime's
      // — leases, rate limits, timeouts — stays on the instance's own clock
      ...(pin.time === undefined
        ? pin.now === undefined
          ? {}
          : { businessClock: new VirtualClock(pin.now) }
        : {
            businessClock: pin.time.clock,
            observers: [pin.time.endings],
            onPassEnded: pin.time.endings.passed,
          }),
      reused: sharedRateLimitsOf(base),
    },
  };
}

/**
 * The application as `agboss eval run` builds it (#884): assembled as `createApp` assembles it, its
 * storage in memory — the suite needs no database, writes no row to a durable store and never
 * connects to one. Each attempt is rebuilt from this instance (`withAttemptApp`); this one runs no execution, so
 * it connects no MCP server (unless `options` say how: a test's stubs, a shadow replay's frozen callers).
 * TODO #1907: its services' start hooks run once, outside every attempt's boundaries.
 */
export async function builtForEvalOf(
  application: Class,
  options: BuildApplicationOptions = {},
  suite = "eval",
): Promise<BuiltApplication> {
  const assembled = isolatedAssembledOf(
    await applicationOf(application, { ...options, hasVirtualWorker: true }),
    options.container,
  );
  return buildApplication(
    assembled,
    guardedOptionsOf(assembled, { connectMcp: idleMcpConnect, ...options }),
    {
      database: new InMemoryDatabase(),
      registersBuild: true,
      piiTestKey: evalPiiKeyOf(suite),
    },
  );
}
