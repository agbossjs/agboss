import { amendedApplicationOf, type ApplicationOptions } from "../application/application.js";
import { isolatedChildrenOf } from "../application/isolated-worker-rules.js";
import { depsOf } from "../components/container/container.js";
import {
  injectAsOf,
  isClassProvider,
  provide,
  type Class,
  type Provider,
  type ServiceEntry,
  type Token,
} from "../components/injection.js";
import {
  INFRASTRUCTURE_DEFAULTS,
  infrastructureContractOf,
  STORE_CONTRACTS,
} from "../infrastructure/contracts.js";
import { TestSetupError } from "./errors.js";

/**
 * The application the proofs of a workflow with no test run on (#1625): the declared one with none of its
 * infrastructure. `testWith` keeps the stores an application lists, because a test chooses them; nobody chose them for a
 * proof, and what they name may be the production database. So `storage` is taken out of the options, and so is every
 * provider that implements an infrastructure contract — found by the contract it extends, never by a list of names —
 * before anything is assembled or constructed: each contract is then its built-in in-memory default.
 */

const isClass = (value: unknown): value is Class => typeof value === "function";

/** What was taken out of an application, for the workflow that reaches it all the same. */
export interface Detachment {
  /** The stores the application gives behind tokens of its own: the contract of each. */
  readonly tokens: Map<Token, Class>;
  /** The listed classes a listed store is constructed with that serve a port too: whether a workflow needs one is told by its graph. */
  readonly shared: Set<Class>;
}

export const newDetachment = (): Detachment => ({ tokens: new Map(), shared: new Set() });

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

/**
 * What is left of a store that is taken out: behind a token of the project's own an empty value, so that the application
 * assembles and `detachedPartsOf` refuses the workflow that reads it, by name.
 */
function behindToken(removed: Provider | ServiceEntry, { tokens }: Detachment): ServiceEntry[] {
  const contract = contractOfProvider(removed);
  if (isClass(removed) || isClass(removed.provide) || contract === undefined) return [];
  tokens.set(removed.provide, contract);
  return [provide(removed.provide, {})];
}

/** `listed` without the infrastructure, and without the classes only the infrastructure is constructed with (its connection). */
function withoutInfrastructure<TEntry extends Provider | ServiceEntry>(
  listed: readonly TEntry[],
  detachment: Detachment,
): (TEntry | ServiceEntry)[] {
  const removed = listed.filter((one) => contractOfProvider(one) !== undefined);
  const needed = reachedBy(removed.flatMap((one) => (isClass(one) ? [one] : [])));
  return listed.flatMap((one): (TEntry | ServiceEntry)[] => {
    if (removed.includes(one)) return behindToken(one, detachment);
    if (!isClass(one) || !needed.has(one)) return [one];
    // a class another component injects is still created for it: a decorated class needs no listing, unless by its port
    if (injectAsOf(one).length === 0) return [];
    detachment.shared.add(one);
    return [one];
  });
}

/** The options with no infrastructure and `storage` for the declared one; an isolated child, which a process of its own runs, is refused. */
const detachedOptionsOf =
  (storage: Class | undefined, detachment: Detachment) =>
  (options: ApplicationOptions): ApplicationOptions => {
    const [isolated] = isolatedChildrenOf(options, undefined);
    if (isolated !== undefined)
      throw new TestSetupError({
        message: `${isolated.name} runs with ChildPlacement.IsolatedWorker, in a process of its own over a database the processes share: a proof with no test starts neither — write a test of the workflow and run the proof there`,
      });
    const { providers = [], services = [] } = options;
    return {
      ...options,
      storage,
      providers: withoutInfrastructure(providers, detachment),
      services: withoutInfrastructure(services, detachment),
    };
  };

/**
 * The application as the proofs run it, its rows in `storage`: the built-in stores in memory when undefined. What its
 * assembly takes out is told in `detachment`.
 */
export const detachedApplicationOf = (
  application: Class,
  storage?: Class,
  detachment = newDetachment(),
): Class => amendedApplicationOf(application, detachedOptionsOf(storage, detachment));
