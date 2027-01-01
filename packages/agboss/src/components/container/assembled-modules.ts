import { BOUNDED_CONTRACTS, INFRASTRUCTURE_DEFAULTS } from "../../infrastructure/contracts.js";
import { createdClassesOf, type Class, type Provider } from "../injection.js";
import type { WorkflowMeta } from "../meta-types.js";
import type { ContainerOptions, ContainerSources } from "./container.js";
import { implementsContract, type ProviderModule } from "./registrations.js";

/**
 * The modules a workflow was assembled with: its own, its application's and the other workflows'. A container
 * that is no application instance's (`agboss check`, `describe`, `agboss rag index`) is built from the same
 * modules the dependency graph was checked against, so a dependency it cannot resolve is one `createApp`
 * cannot resolve either.
 */
const assembledWith = new WeakMap<WorkflowMeta, readonly ProviderModule[]>();

/** Whether the provider is a store of the application: outside an instance none is opened. */
const isStore = (provider: Provider): boolean =>
  createdClassesOf([provider]).some((cls) =>
    [...BOUNDED_CONTRACTS].some((contract) => implementsContract(cls, contract)),
  );

/** The workflow's providers as modules of the app's container (#261: one container per app). */
export const providerModulesOf = (bundle: WorkflowMeta): readonly ProviderModule[] => [
  bundle.services === undefined
    ? { owner: bundle.name, providers: bundle.providers ?? [] }
    : {
        owner: bundle.name,
        providers: [...(bundle.providers ?? []), ...bundle.services],
        services: bundle.services,
      },
];

/** Remembers the modules `bundle` was assembled with, without the stores they list. */
export function rememberModules(bundle: WorkflowMeta, modules: readonly ProviderModule[]): void {
  assembledWith.set(
    bundle,
    modules.map((module) => ({
      ...module,
      providers: module.providers.filter((provider) => !isStore(provider)),
    })),
  );
}

/**
 * The built-in time, ids and log of a container outside an application instance: a component that reads
 * `Clock` there gets one that works. The stores have none: nothing is stored outside an instance.
 */
const STANDALONE_DEFAULTS: ReadonlyMap<Class, Class> = new Map(
  [...INFRASTRUCTURE_DEFAULTS].filter(([contract]) => !BOUNDED_CONTRACTS.has(contract)),
);

/**
 * What a workflow's container is made of: in an application instance the workflow's own modules (the instance
 * has the application's), elsewhere those the workflow was assembled with.
 */
export function containerModulesOf(
  bundle: WorkflowMeta,
  options: ContainerOptions | undefined,
): Pick<ContainerSources, "modules" | "defaults"> {
  const own = providerModulesOf(bundle);
  return options?.application === undefined
    ? { modules: assembledWith.get(bundle) ?? own, defaults: STANDALONE_DEFAULTS }
    : { modules: own };
}
