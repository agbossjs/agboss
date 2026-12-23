import { ConfigError } from "../core/error-families/config-errors.js";
import {
  createContainer,
  UnavailableValue,
  type ApplicationContainer,
  type ContainerOptions,
} from "../components/container/container.js";
import type { ProviderModule } from "../components/container/registrations.js";
import type { Class, Token } from "../components/injection.js";
import { CONTEXT_TOKENS, contextValuesOf } from "../components/context-tokens.js";
import {
  contextsOutsideExecution,
  type RuntimeContexts,
} from "../flow/context/runtime-contexts.js";
import {
  CheckedIdGenerator,
  Clock,
  IdGenerator,
  clockEntriesOf,
  StoreClock,
} from "../infrastructure/clock.js";
import { IN_MEMORY_DATABASE } from "../infrastructure/in-memory-database.js";
import { InMemoryDatabase } from "../infrastructure/in-memory-database.js";
import { OutboundMasking } from "../app/outbound-masking.js";
import { ComponentOptions } from "../components/component-options.js";
import {
  CONTAINER_DEFAULTS,
  INFRASTRUCTURE_DEFAULTS,
  TEST_CONTAINER_DEFAULTS,
  infrastructureOf,
  type Infrastructure,
} from "../infrastructure/contracts.js";
import type { BudgetListing } from "../app/app-deps.js";
import { StoreBounds } from "../app/store-bounds.js";
import type { AssembledWorkflow } from "../workflow.js";
import { containerProvidersOf } from "../models/resolution.js";
import { settingsEntriesOf, type ResolvedStorage } from "../storage/settings.js";
import { resolvedStorageOfOptions } from "../storage/storage-fields.js";
import { attachedBudgetsOf, budgetsOfApplication } from "../budgets/budget-rules.js";
import { envOfProcess } from "../environments/define-env.js";
import { applicationDeclarationOf, applicationsListing } from "./application.js";

/** What the shared container of an application instance is built from besides its providers. */
export interface ApplicationContainerSources {
  readonly modules: readonly ProviderModule[];
  /** The instance's clock, created first (`clockOf`): the runtime's — leases, rate limits, timeouts, waits. */
  readonly clock: Clock;
  /** The business time (#884): what a component injecting `Clock` reads; absent = `clock`. */
  readonly businessClock?: Clock | undefined;
  /** The time the stores decide a lease's expiry by (#533): a test's clock, else the database's. */
  readonly storeClock?: StoreClock | undefined;
  /**
   * The ids of a test's instance (#313, shared by its instances): used unless the application
   * lists an `IdGenerator`. Resolved before the stores, which inject it (`idGeneratorOf`).
   */
  readonly idGenerator?: IdGenerator | undefined;
  /**
   * The instance's context levels (#261): its `ApplicationContext` — whose `instanceId` is the
   * holder of its leases (#265 S63) — and the declared context classes.
   */
  readonly contexts: RuntimeContexts;
  /** Where the in-memory defaults keep their rows; a new one unless a test shares one. */
  readonly database?: InMemoryDatabase | undefined;
  /**
   * Instances an earlier app of the same test already created (its infrastructure): reused, so a
   * paused execution survives `recoverApp()`. Empty in production.
   */
  readonly instances?: ReadonlyMap<Class, unknown>;
  /** A test's instance (`testWith`): an unlisted `Logger` is silent. */
  readonly quiet?: boolean | undefined;
  /** Whether a call's request is stored only masked (#505), as `Idempotency` reads it; else it is. */
  readonly outboundMasking?: OutboundMasking | undefined;
  /** The storage components' drivers' settings, resolved (#1321): what the connections read. */
  readonly storage?: ResolvedStorage | undefined;
  /** The options of the components as the selected profiles leave them (#1318c): what every reader asks; none = as declared. */
  readonly componentOptions?: ComponentOptions | undefined;
  /** The store bounds of the instance the container is another one of (#1665): one dry run reaches the stores of both. */
  readonly bounds?: StoreBounds | undefined;
}

/** The parts every container of one application instance shares (one instance per class). */
export function applicationContainerOf(
  sources: ApplicationContainerSources,
  options: ContainerOptions = {},
): ApplicationContainer {
  const { clock } = sources;
  const bounds = sources.bounds ?? new StoreBounds(clock);
  const minting = idGeneratorOf(sources.modules, options, sources.idGenerator);
  // every id the framework mints is checked at the mint (#578); its own class gets it as it is
  const idGenerator = new CheckedIdGenerator(minting);
  return {
    modules: sources.modules,
    core: new Map<Token, unknown>([
      ...clockEntriesOf(sources, sources.storeClock),
      [IdGenerator, idGenerator],
      [IN_MEMORY_DATABASE, sources.database ?? new InMemoryDatabase()],
      ...settingsEntriesOf(sources.storage),
      [ComponentOptions, sources.componentOptions ?? ComponentOptions.none],
      // no assembled settings (a store opened on its own): fail closed, every request masked (#795)
      [OutboundMasking, sources.outboundMasking ?? new OutboundMasking({ requiresMask: true })],
      ...contextValuesOf(sources.contexts),
    ]),
    bounds,
    defaults: sources.quiet === true ? TEST_CONTAINER_DEFAULTS : CONTAINER_DEFAULTS,
    // a listed clock or id generator asked for by its own class is the same instance
    instances: new Map([
      // reused from an earlier app: bounded again, on this instance's clock and log (#928)
      ...[...(sources.instances ?? [])].map(([cls, instance]): [Token, unknown] => [
        cls,
        bounds.decorate(cls, instance),
      ]),
      [clock.constructor as Class, clock],
      [minting.constructor as Class, minting],
    ]),
  };
}

/** The contexts while the clock is created: they read their `startedAt` from it. */
const contextsNotYet = (why: string): ReadonlyMap<Token, unknown> =>
  new Map(
    CONTEXT_TOKENS.map((token) => [
      token,
      new UnavailableValue(
        (dependant) => `${dependant} cannot depend on the application's contexts: ${why}`,
      ),
    ]),
  );

/**
 * The instance's clock (#262), created before anything else: the one class in
 * `@Application({ providers })` that `extends Clock`, else the system's. `onCreate` gets it (its
 * lifecycle hooks run with the others').
 */
export function clockOf(modules: readonly ProviderModule[], options: ContainerOptions = {}): Clock {
  const core = contextsNotYet("the Clock is created before them (their startedAt is read from it)");
  const sources = { modules, core, defaults: INFRASTRUCTURE_DEFAULTS };
  const clock = createContainer(sources, options).get(Clock);
  if (!(clock instanceof Clock))
    throw new ConfigError.Component({ message: "the application's Clock is not a Clock" });
  return clock;
}

/**
 * The instance's id generator (#313), created before the stores that inject it: the one class in
 * `@Application({ providers })` that `extends IdGenerator`, else `fallback` (a test's sequential
 * one, shared by its instances), else `RandomIdGenerator`. It may not depend on the contexts.
 */
export function idGeneratorOf(
  modules: readonly ProviderModule[],
  options: ContainerOptions = {},
  fallback?: IdGenerator,
): IdGenerator {
  const core = contextsNotYet("the IdGenerator is created before the stores that inject it");
  const own = fallback?.constructor as Class | undefined;
  const defaults = new Map<Class, Class>([
    ...INFRASTRUCTURE_DEFAULTS,
    ...(own === undefined ? [] : [[IdGenerator, own] as const]),
  ]);
  const instances = new Map<Token, unknown>(own === undefined ? [] : [[own, fallback]]);
  const application = { modules: [], core: new Map<Token, unknown>(), defaults, instances };
  const container = createContainer({ modules, core, defaults }, { ...options, application });
  const generator = container.get(IdGenerator);
  if (!(generator instanceof IdGenerator)) {
    throw new ConfigError.Component({
      message: "the application's IdGenerator is not an IdGenerator",
    });
  }
  return generator;
}

/**
 * The application's infrastructure, from its container: each contract's listed implementation,
 * else the built-in default. Created before any workflow, so every workflow shares the instances.
 */
export function resolveInfrastructure(
  application: ApplicationContainer,
  options: ContainerOptions,
): Infrastructure {
  const decorate = application.bounds?.decorate;
  const withBounds = decorate === undefined ? options : { ...options, decorate };
  const container = createContainer(
    { modules: [], core: new Map() },
    { ...withBounds, application },
  );
  return infrastructureOf((contract) => container.get(contract));
}

/**
 * Instances of listed classes from the application's container (its observers): created now, once
 * each, with their lifecycle hooks (`options.onCreate`) — a test's mock replaces one.
 */
export function resolveListed(
  application: ApplicationContainer,
  options: ContainerOptions,
  classes: readonly Class[],
): unknown[] {
  const container = createContainer({ modules: [], core: new Map() }, { ...options, application });
  return classes.map((cls) => container.get(cls));
}

/**
 * The application that assembled the workflow, else the one loaded application that lists it (none:
 * it stands alone, or two list it).
 */
function listingApplicationOf(bundle: AssembledWorkflow) {
  if (bundle.application !== undefined) return applicationDeclarationOf(bundle.application);
  const [only, ...others] = applicationsListing(bundle.graph.type);
  return only === undefined || others.length > 0 ? undefined : applicationDeclarationOf(only);
}

/**
 * The budgets of a workflow run on its own (eval, replay, golden, compare): its application's
 * (#261), so those runs are checked and counted like the application's; none when it stands alone.
 */
export function standaloneBudgetsOf(bundle: AssembledWorkflow): BudgetListing | undefined {
  const declaration = listingApplicationOf(bundle);
  if (declaration === undefined) return undefined;
  const { options } = declaration;
  // the profile the workflow was assembled under: its limits and its attached budgets, as the application counts them
  const { budgetOverlays } = bundle;
  const overlaid = { ...options, budgetOverlays };
  return {
    budgets: budgetsOfApplication(overlaid),
    attached: attachedBudgetsOf(overlaid),
    ...(budgetOverlays === undefined ? {} : { budgetOverlays }),
    applicationName: options.name,
  };
}

/** The providers of the one loaded application that lists the workflow (none: it stands alone). */
function applicationProvidersOf(bundle: AssembledWorkflow): ProviderModule {
  const declaration = listingApplicationOf(bundle);
  if (declaration === undefined) return { owner: bundle.config.name, providers: [] };
  const { options } = declaration;
  return {
    owner: options.name,
    declaredIn: "@Application",
    providers: containerProvidersOf(options.providers),
  };
}

/**
 * The application container of a workflow run on its own (eval, replay, golden, compare, studio)
 * and the infrastructure built on it: its application's — the implementations it lists (its SQLite
 * file, so records persist across processes, #265), else the built-in in-memory defaults. The
 * workflow's components share it — the storage's settings (`SqliteConnection` reads its path) and
 * its stores — as in `createApp`, the storage read from `options.processEnv` (default: the
 * process's). `onCreate` gets every instance created (their lifecycle hooks: a SQLite connection
 * is closed at the end).
 */
export function standaloneApplicationOf(
  bundle: AssembledWorkflow,
  options: {
    readonly processEnv?: NodeJS.ProcessEnv | undefined;
  },
  onCreate?: (instance: unknown) => void,
): { readonly application: ApplicationContainer; readonly infrastructure: Infrastructure } {
  const modules = [applicationProvidersOf(bundle)];
  // the same process for the storage's references and for `deps: [appEnv]` (the default is the real one)
  const envOf = envOfProcess(options.processEnv);
  const container = onCreate === undefined ? { envOf } : { envOf, onCreate };
  const clock = clockOf(modules, container);
  const storage = resolvedStorageOfOptions(
    listingApplicationOf(bundle)?.options.storage,
    options.processEnv ?? process.env,
  );
  const application = applicationContainerOf(
    {
      modules,
      clock,
      storage,
      componentOptions: bundle.componentOptions,
      contexts: contextsOutsideExecution(bundle.config, clock),
    },
    container,
  );
  return { application, infrastructure: resolveInfrastructure(application, container) };
}
