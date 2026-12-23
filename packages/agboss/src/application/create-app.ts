import { stopComponents } from "../components/container/lifecycle.js";
import type { BuildOptions } from "../app/app-deps.js";
import type { BuiltApp } from "../app/create-app.js";
import type { CreateAppOptions } from "../app/create-app-options.js";
import type { App, AnyTenantApp } from "../app/types.js";
import type { ContainerOptions } from "../components/container/container.js";
import type { Class } from "../components/injection.js";
import { contextsOf } from "./instance-contexts.js";
import { overriddenProcessEnv, withEnvOverrides } from "./env-overrides.js";
import { assertBindingsUnambiguous, startSecretRotation } from "./secret-rotation.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { gatedInfrastructure } from "./lease-gate.js";
import { applicationContainerOf, clockOf, resolveInfrastructure } from "./application-container.js";
import { instanceAppOf } from "./compose-app.js";
import { dryRunHostOf } from "./dry-run-host.js";
import { closeOnStopSignals } from "./stop-signals.js";
import { sourcesOf } from "./instance-sources.js";
import { applicationOf, type AssembledApplication } from "./assemble.js";
import { productionOptionsOf } from "./app-options.js";
import type { InstanceSeams } from "./instance-seams.js";

export type { InstanceSeams } from "./instance-seams.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { observersOf } from "./observers.js";
import { attachedBudgetsOf, budgetsOfApplication } from "../budgets/budget-rules.js";
import type { BudgetListing } from "../app/app-deps.js";
import { attachChannelInbound } from "../metrics/channel-metrics.js";
import { withExecutionControl as byId } from "../app/tree-control.js";
import type { ApplicationClass } from "./types.js";
import { instancePiiOf } from "./instance-pii.js";
import { applicationIdempotencyKeysOf } from "./idempotency-key.js";
import type * as InstanceSteps from "./instance-steps.js";
import { lazyLoad, systemClock, type Clock } from "../infrastructure/clock.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type * as StartWorkflows from "./start-workflows.js";
import { surfaceOf } from "./instance-workers.js";
import { buildOf } from "./instance-build.js";
import { buildPartsOf, withBuild } from "./instance-own-build.js";
import { logSinkOf } from "./log-sink.js";

/** An application instance with the parts it was built from (the testing toolkit reads them). */
export interface BuiltApplication {
  readonly app: AnyTenantApp;
  readonly assembled: AssembledApplication;
  readonly workflows: readonly BuiltApp[];
  readonly infrastructure: Infrastructure;
  /** Resolves when `app.close()` has finished. */
  readonly closed: Promise<void>;
  /** The instance's log (its `Logger`, stamped by its clock). */
  readonly log: FrameworkLog;
  /**
   * Another instance of the same application, built the same way (its options, its seams) with
   * `change` applied: what an eval attempt builds for itself (#884). It never listens for stop
   * signals; the caller closes it.
   */
  readonly rebuild: (change?: BuiltApplicationChange) => Promise<BuiltApplication>;
}

/** What a `rebuild` changes: the assembled application, and the seams over the instance's own. */
export interface BuiltApplicationChange {
  readonly assembled?: AssembledApplication;
  readonly seams?: InstanceSeams;
}

/** The instance's step slots and running step bodies (#332, #367), loaded with the instance. */
const instancePartsOf = async (
  ...args: Parameters<typeof InstanceSteps.instancePartsOf>
): Promise<InstanceSteps.SharedInstanceParts> =>
  (await lazyLoad(import("./instance-steps.js"))).instancePartsOf(...args);

/**
 * Starts the application's workflows (#1553): their runtime — the app, its runners, the model calls —
 * loads with the instance, not when the root is read. LangChain core 1.5 loads LangSmith's REST client
 * with its singletons (~50 modules more than 1.2), which the root's module budget has no room for.
 */
const startWorkflows = async (
  ...args: Parameters<typeof StartWorkflows.startWorkflows>
): ReturnType<typeof StartWorkflows.startWorkflows> =>
  (await lazyLoad(import("./start-workflows.js"))).startWorkflows(...args);

/** The budgets every workflow of the application counts against. */
export const budgetsOf = (assembled: AssembledApplication): BudgetListing => {
  // the child workflows a listed one launches count too: a budget one of them attaches is the application's
  const workflows = assembled.workflows.map((one) => one.graph.type);
  return {
    budgets: budgetsOfApplication({
      budgets: assembled.budgets,
      workflows,
      budgetOverlays: assembled.budgetOverlays,
    }),
    attached: attachedBudgetsOf({ workflows, budgetOverlays: assembled.budgetOverlays }),
    ...(assembled.budgetOverlays === undefined ? {} : { budgetOverlays: assembled.budgetOverlays }),
    applicationName: assembled.name,
  };
};

/**
 * Builds an assembled application into one instance: one container for the application (its
 * infrastructure first, then every workflow's components), then `onInit` → `onStart` of every
 * component the container created — once, for all the workflows.
 */
export const buildApplication = async (
  assembled: AssembledApplication,
  options: BuildOptions = {},
  seams: InstanceSeams = {},
): Promise<BuiltApplication> => {
  // #1619: the secrets a cloud store holds, fetched before anything starts: a failure here has nothing to close
  const bindings = options.cloudSecrets === false ? [] : assembled.secretBindings;
  assertBindingsUnambiguous(assembled);
  // the refresh runs on the application's own Clock, so it is made now (once: the instance is built on it)
  const early: unknown[] = [];
  const clock =
    seams.clock ??
    (bindings.length === 0
      ? undefined
      : clockOf(assembled.modules, {
          ...options.container,
          onCreate: (instance) => {
            early.push(instance);
            options.container?.onCreate?.(instance);
          },
        }));
  // #1461: a build that is not the attested one is refused before any secret is fetched
  const build = seams.build ?? (await buildOf(assembled, options, seams));
  const rotation = await startSecretRotation(bindings, {
    clock: clock ?? systemClock,
    processEnv: overriddenProcessEnv(options, assembled.envOverrides),
    fetch: options.secretsFetch ?? globalThis.fetch,
  }).catch(async (error: unknown) => {
    // what the container made for the Clock is destroyed: nothing else holds it
    await stopComponents(early).catch(() => undefined);
    throw error;
  });
  try {
    // the profiles' `configureEnv` values stand in for the process's, per defineEnv key
    return await builtOn(
      assembled,
      withEnvOverrides(options, assembled.envOverrides, rotation?.secrets),
      {
        ...seams,
        ...(clock === undefined ? {} : { clock, earlyCreated: early }),
        rotation,
        build,
      },
    );
  } catch (error) {
    await rotation?.close();
    throw error;
  }
};

/** `rebuild`: the same assembly keeps the build it was checked as, another one is checked as it starts (#1461). */
const rebuilderOf =
  (assembled: AssembledApplication, options: BuildOptions, seams: InstanceSeams) =>
  async (change: BuiltApplicationChange = {}): Promise<BuiltApplication> =>
    builtOn(change.assembled ?? assembled, options, {
      ...seams,
      // the Clock the first instance's secrets run on is that instance's to destroy
      earlyCreated: undefined,
      // the rebuilt instance reads the same live secrets; their refresh is the first instance's to stop
      rotation: undefined,
      build:
        change.assembled === undefined
          ? seams.build
          : await buildOf(change.assembled, options, seams),
      ...change.seams,
    });

/** The container's `onCreate`: keeps each instance the container creates for the lifecycle, then tells the caller's hook. */
const createdIn =
  (created: unknown[], options: BuildOptions) =>
  (instance: unknown): void => {
    created.push(instance);
    options.container?.onCreate?.(instance);
  };

/** The application's container: one per instance, over the sources of its contexts and the seams. */
function sharedOf(
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
  parts: {
    readonly clock: Clock;
    readonly contexts: RuntimeContexts;
    readonly processEnv: NodeJS.ProcessEnv;
    readonly onCreate: (instance: unknown) => void;
  },
) {
  const { clock, contexts, processEnv, onCreate } = parts;
  const sources = sourcesOf(assembled, { clock, contexts, seams, processEnv });
  const { database, reused: instances, quiet, storeClock } = seams;
  const own = {
    ...sources,
    ...{ database, instances, quiet, storeClock, businessClock: seams.businessClock },
    ...{ outboundMasking: assembled.outboundMasking },
  };
  const shared = applicationContainerOf(own, { ...options.container, onCreate });
  // #1620: a dry run of this instance is answered by overlays of its stores, over the same clock and ids
  const { bounds } = shared;
  if (bounds === undefined) return { shared, dryRun: undefined };
  bounds.routesDryRun = true;
  return {
    shared,
    dryRun: dryRunHostOf({ ...own, instances: undefined, database: undefined }, bounds),
  };
}

async function builtOn(
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
): Promise<BuiltApplication> {
  const { build } = seams;
  const created: unknown[] = [];
  const onCreate = createdIn(created, options);
  // #1619: the rotating secrets end with the instance, after everything that reads them
  created.push(...(seams.earlyCreated ?? []));
  if (seams.rotation !== undefined) created.push({ onDestroy: () => seams.rotation?.close() });
  // the clock first: the contexts read their start from it
  const clock = seams.clock ?? clockOf(assembled.modules, { ...options.container, onCreate });
  const contexts = contextsOf(assembled, options, seams, clock);
  const processEnv = options.processEnv ?? process.env;
  const sharedParts = { clock, contexts, processEnv, onCreate };
  const { shared, dryRun } = sharedOf(assembled, options, seams, sharedParts);
  const container: ContainerOptions = { ...options.container, application: shared };
  const resolved = resolveInfrastructure(shared, { ...container, onCreate });
  const gated = gatedInfrastructure(resolved, seams.leaseGate);
  const { piiKey, mask, log, logs, infrastructure } = instancePiiOf(assembled, {
    ...{ shared, processEnv, seams, contexts, clock, infrastructure: gated, build },
    ...{ otel: await logSinkOf(options), container: { ...container, onCreate } },
  });
  seams.rotation?.attach(log);
  const instance = await instancePartsOf(assembled, clock, log, infrastructure, contexts);
  const workflows: BuiltApp[] = [];
  const seen = { assembled, shared, log, seams, mask, created, instance, infrastructure, build };
  const observed = await observersOf(seen, { ...container, onCreate }, options);
  const { observer, auditLog } = observed;
  const own = await buildPartsOf(assembled, observed, {
    ...{ build, infrastructure, log, contexts, clock, role: options.role },
    registers: seams.registersBuild,
  });
  const common = withBuild(
    {
      ...{ infrastructure, created, auditLog, processEnv, build, role: options.role },
      ...own,
    },
    instance,
  );
  // #825: its business-key fingerprints' keys, a Secret of their own (a test's when unset)
  const keys = applicationIdempotencyKeysOf(assembled, processEnv, seams.idempotencyTestKeys);
  const parts = { ...common, contexts, observer, piiKey, budgets: budgetsOf(assembled), ...keys };
  await startWorkflows(
    assembled,
    { options: { ...options, container }, parts, mask, created },
    workflows,
  );
  const surface = surfaceOf(common, { observer, log, contexts, logs, dryRun }, seams);
  const rebuild = rebuilderOf(assembled, options, seams);
  const app = byId(instanceAppOf(assembled, workflows, surface), workflows);
  // `reportChannelInbound(app, …)` counts on this instance's meters (#1612)
  if (observed.onChannelInbound !== undefined)
    attachChannelInbound(app.app, observed.onChannelInbound);
  return { ...app, assembled, workflows, rebuild };
}

/**
 * Builds an `@Application` into an app instance: every workflow assembled (all assembly errors at
 * once), the profiles next to the application file layered, one container, the components' `onInit` →
 * `onStart` — `const app = await createApp(JobScoutApplication, { profile: "prod" })`; then
 * `app.execute(ScreeningWorkflowStart, input)` runs the workflow of that start,
 * `app.resume({ pauseId, decision })`, `app.close()` — also on SIGTERM / SIGINT (#265 S51).
 */
export async function createApp<TApplication extends Class>(
  application: ApplicationClass<TApplication>,
  options: CreateAppOptions = {},
): Promise<App<InstanceType<TApplication>>> {
  // the instance enforces the tenant at run time; the type asks for it per the application's brand
  return (await builtApplicationOf(application, productionOptionsOf(options))).app;
}

/**
 * What the internal build path takes (#834): `createApp`'s options and the seams a test or a tool
 * replaces — the process environment, the model gateway, the providers' HTTP client, MCP transports,
 * the container's hooks, the branch scheduler, the run's chaos. `testWith`, the CLI and the
 * framework's own tests go through it; never an option of `createApp`.
 */
export interface BuildApplicationOptions extends CreateAppOptions, BuildOptions {}

/**
 * An app instance on the internal build path (#834): `createApp` with its seams — and never the
 * test's idempotency keys: those are given by the test paths only (`testWith`, `createTestAppWith`
 * of `@agboss/core/testing`).
 */
export async function createAppWith(
  application: Class,
  options: BuildApplicationOptions = {},
): Promise<AnyTenantApp> {
  return (await builtApplicationOf(application, options)).app;
}

/**
 * `createApp` with the parts the instance was built from (internal: `agboss eval run`, #396 PR 2,
 * runs suites on them) — the same assembly, environment, container and stop signals; `chaos`
 * (#396 PR 6) injects failures into its model calls, an option of this internal path only.
 */
export async function builtApplicationOf(
  application: Class,
  options: BuildApplicationOptions = {},
  seams: InstanceSeams = {},
): Promise<BuiltApplication> {
  const assembled = await applicationOf(application, options);
  const built = await buildApplication(assembled, options, seams);
  // the internal path (the CLI, the framework's tests) listens unless told not to; `createApp` does not unasked
  if (options.handleSignals ?? true) closeOnStopSignals(built);
  return built;
}
