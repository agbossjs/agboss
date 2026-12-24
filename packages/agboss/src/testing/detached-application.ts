import { amendedApplicationOf, type ApplicationOptions } from "../application/application.js";
import type { AssembledApplication } from "../application/assemble.js";
import { isolatedChildrenOf } from "../application/isolated-worker-rules.js";
import { depsOf } from "../components/container/container.js";
import {
  isClassProvider,
  type Class,
  type Provider,
  type ServiceEntry,
} from "../components/injection.js";
import {
  INFRASTRUCTURE_DEFAULTS,
  infrastructureContractOf,
  STORE_CONTRACTS,
} from "../infrastructure/contracts.js";
import { TestSetupError } from "./errors.js";
import { usedComponentsOf } from "./workflow-parts.js";

/**
 * The application the proofs of a workflow with no test run on (#1625): the declared one with none of its
 * infrastructure. `testWith` keeps the stores an application lists, because a test chooses them; nobody chose them for a
 * proof, and what they name may be the production database. So `storage` is taken out of the options, and so is every
 * provider that implements an infrastructure contract — found by the contract it extends, never by a list of names —
 * before anything is assembled or constructed: each contract is then its built-in in-memory default.
 */

const isClass = (value: unknown): value is Class => typeof value === "function";

/** The infrastructure contract a listed provider stands for: its class, the class or the value behind its token, or the token. */
function contractOfProvider(provider: Provider | ServiceEntry): Class | undefined {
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

/** Every class `cls` is constructed with, its own dependencies' too. */
function reachedBy(classes: readonly Class[]): ReadonlySet<Class> {
  const reached = new Set<Class>();
  const visit = (cls: Class): void => {
    for (const dep of depsOf(cls))
      if (isClass(dep) && !reached.has(dep)) {
        reached.add(dep);
        visit(dep);
      }
  };
  classes.forEach(visit);
  return reached;
}

/** `listed` without the infrastructure, and without the classes only the infrastructure is constructed with (its connection). */
function withoutInfrastructure<TEntry extends Provider | ServiceEntry>(
  listed: readonly TEntry[],
): TEntry[] {
  const removed = listed.filter((one) => contractOfProvider(one) !== undefined);
  const needed = reachedBy(removed.flatMap((one) => (isClass(one) ? [one] : [])));
  // a class another component needs is still created for it: a decorated class needs no listing
  return listed.filter((one) => !removed.includes(one) && !(isClass(one) && needed.has(one)));
}

/** The options with no storage and no infrastructure; an isolated child, which a process of its own runs, is refused. */
function detachedOptionsOf(options: ApplicationOptions): ApplicationOptions {
  const [isolated] = isolatedChildrenOf(options, undefined);
  if (isolated !== undefined)
    throw new TestSetupError({
      message: `${isolated.name} runs with ChildPlacement.IsolatedWorker, in a process of its own over a database the processes share: a proof with no test starts neither — write a test of the workflow and run the proof there`,
    });
  const { providers = [], services = [] } = options;
  return {
    ...options,
    storage: undefined,
    providers: withoutInfrastructure(providers),
    services: withoutInfrastructure(services),
  };
}

/** The application as the proofs run it. */
export const detachedApplicationOf = (application: Class): Class =>
  amendedApplicationOf(application, detachedOptionsOf);

/**
 * Refuses, before anything is constructed, an application one of whose components injects a store by its own class: the
 * in-memory default does not stand in for that class, so the store itself would be constructed.
 */
export function assertDetached(assembled: AssembledApplication): void {
  const defaults = new Set(INFRASTRUCTURE_DEFAULTS.values());
  for (const cls of [...usedComponentsOf(assembled)].flatMap((one) => [one, ...reachedBy([one])]))
    for (const dep of depsOf(cls)) {
      const contract = isClass(dep) ? infrastructureContractOf(dep) : undefined;
      if (!isClass(dep) || contract === undefined || !STORE_CONTRACTS.includes(contract)) continue;
      if (dep === contract || defaults.has(dep)) continue;
      throw new TestSetupError({
        message: `${cls.name} injects the store ${dep.name} by its own class, so a proof with no test cannot give it a store in memory: inject its contract, ${contract.name}, or write a test of the workflow`,
      });
    }
}
