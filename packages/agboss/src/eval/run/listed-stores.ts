import type { AssembledApplication } from "../../application/assemble.js";
import type { ProviderModule } from "../../components/container/registrations.js";
import type { ContainerOptions } from "../../components/container/container.js";
import {
  tokenName,
  type Class,
  type Provider,
  type ServiceEntry,
  type Token,
} from "../../components/injection.js";
import { infrastructureContractOf } from "../../infrastructure/contracts.js";
import { FileRepository } from "../../infrastructure/file.repository.js";
import { InMemoryFileRepository } from "../../infrastructure/in-memory-file.repository.js";
import { classOf } from "../../storage/storage-assembly.js";
import {
  contractOfProvider,
  isListedStore,
  isOwnStoreClass,
  withoutProviders,
  type Leaving,
} from "../../testing/in-memory-stores.js";
import { ownStoreUseOf, type OwnStoreUse } from "../../testing/own-store-use.js";
import type { ServiceBindings } from "../../testing/services.js";
import { usedComponentsOf } from "../../testing/workflow-parts.js";
import { EvalStoreError } from "./store-not-isolated-error.js";

/**
 * The stores an application lists in `@Application({ providers })` (#1609), taken out of an eval attempt as `testWith`
 * takes them out of a test: each is found by the contract it extends, so whatever it keeps — records, checkpoints,
 * outbound calls, budgets, queues, the audit log — is the attempt's own in memory. What a component injects by the
 * store's own class, or behind a token of the project's, cannot be replaced: the run is refused (`EvalStoreError`).
 */

/** The components of the application that may inject a store: what its containers create, its model providers included. */
const componentsOf = (assembled: AssembledApplication): readonly Class[] => [
  ...usedComponentsOf(assembled),
  ...assembled.workflows.flatMap((one) => one.components ?? []),
  ...assembled.providers.filter((one): one is Class => typeof one === "function"),
  ...assembled.observers,
  ...assembled.healthChecks,
  ...assembled.schedules,
];

/** The classes and tokens the caller gives a value or a class for: what stands behind them is never created. */
export const standInsOf = ({
  replacements = new Map(),
  values = new Map(),
}: Partial<ServiceBindings>): ReadonlySet<Token> =>
  new Set<Token>([...replacements.keys(), ...values.keys()]);

/** The refusal of one component; one that injects the contract gets the attempt's own store. */
function refusalOf({ by, store, token }: OwnStoreUse): EvalStoreError {
  const contract = infrastructureContractOf(store);
  return new EvalStoreError({
    component: by.name,
    store: store.name,
    how:
      token === undefined
        ? `injects ${store.name}, a store of the application's, by its own class`
        : `injects ${tokenName(token)}, behind which the application lists its own ${store.name}`,
    ...(contract === undefined ? {} : { instead: `inject its contract, ${contract.name}` }),
  });
}

/**
 * Throws `EvalStoreError` when a component of `assembled`, or what it is constructed with, takes a store by the store's own
 * class or by a token in `behind`. The classes in `owned` are no components: the storage components' go with their driver.
 */
export function refuseOwnStores(
  assembled: AssembledApplication,
  standIns: ReadonlySet<Token>,
  behind: ReadonlyMap<Token, Class> = new Map(),
  owned: ReadonlySet<Class> = new Set(),
): void {
  const found = ownStoreUseOf(
    componentsOf(assembled).filter((cls) => !owned.has(cls)),
    assembled.modules.flatMap(({ providers }) => providers),
    { behind, isGone: isOwnStoreClass, isStore: isListedStore },
    standIns,
  );
  if (found !== undefined) throw refusalOf(found);
}

/** The application's file store in memory where it listed one of its own: with none, files are kept inline and capped. */
const withFiles = (found: ProviderModule): ProviderModule =>
  found.declaredIn === "@Application"
    ? { ...found, providers: [...found.providers, InMemoryFileRepository] }
    : found;

/** `assembled` with each of its listings as `without` leaves it. */
const withoutThem = (
  assembled: AssembledApplication,
  without: (listed: readonly Provider[]) => readonly Provider[],
): AssembledApplication => ({
  ...assembled,
  providers: without(assembled.providers),
  modules: assembled.modules.map((found) => ({
    ...found,
    providers: without(found.providers),
    ...(found.services === undefined ? {} : { services: without(found.services) }),
  })),
});

/**
 * `assembled` with none of the stores it lists; itself when it lists none. The classes in `owned` are the storage
 * components' (`isolatedAssembledOf` swaps those). Throws `EvalStoreError` when a component would still reach one.
 */
export function withoutListedStores(
  assembled: AssembledApplication,
  owned: ReadonlySet<Class>,
  container: ContainerOptions = {},
): AssembledApplication {
  const behind = new Map<Token, Class>();
  // a connection that serves a port stays for the services that inject it: it is no store
  const leaving: Leaving = { tokens: behind, standInFor: (cls) => cls };
  const isRemoved = (one: Provider | ServiceEntry): boolean => {
    const cls = classOf(one);
    return isListedStore(one) && !(cls !== undefined && owned.has(cls));
  };
  const without = (listed: readonly Provider[]): readonly Provider[] =>
    withoutProviders(listed, isRemoved, leaving);
  const removed = assembled.modules.flatMap(({ providers }) => providers).filter(isRemoved);
  const isolated = removed.length === 0 ? assembled : withoutThem(assembled, without);
  const { overrides: values, replacements } = container;
  refuseOwnStores(isolated, standInsOf({ values, replacements }), behind, owned);
  const hadFiles = removed.some((one) => contractOfProvider(one) === FileRepository);
  return hadFiles ? { ...isolated, modules: isolated.modules.map(withFiles) } : isolated;
}
