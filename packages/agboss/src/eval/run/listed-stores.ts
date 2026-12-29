import type { AssembledApplication } from "../../application/assemble.js";
import type { ProviderModule } from "../../components/container/registrations.js";
import type { ContainerOptions, FoundForToken } from "../../components/container/container.js";
import {
  createdClassesOf,
  InjectionToken,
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
  contractOfValue,
  isListedStore,
  isOwnStoreClass,
  withoutProviders,
  type Leaving,
} from "../../testing/in-memory-stores.js";
import { ownStoreUseOf, type OwnStoreUse } from "../../testing/own-store-use.js";
import { bindingsOf, type ServiceBindings } from "../../testing/services.js";
import { usedComponentsOf } from "../../testing/workflow-parts.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { EvalStoreError } from "./store-not-isolated-error.js";

/**
 * The stores an application lists in `@Application({ providers })` (#1609), taken out of an eval attempt as `testWith`
 * takes them out of a test: each is found by the contract it extends, so whatever it keeps — records, checkpoints,
 * outbound calls, budgets, queues, the audit log — is the attempt's own in memory. What a component injects by the
 * store's own class, or behind a token of the project's, cannot be replaced: the run is refused (`EvalStoreError`).
 *
 * Two things refuse it. The container of every instance of an eval (`guardedContainer`) neither creates such a store nor
 * hands it out, whoever asks: a component, a judge, a `sandbox` class, a workflow's own service. And what the application
 * and the suite list is looked at before anything is constructed (`refuseOwnStores`), so most runs are refused at $0.
 */

/** What was taken out of an application. */
export interface TakenOut {
  /** The tokens of the project's own that a store stood behind: the contract of each. */
  readonly behind: ReadonlyMap<Token, Class>;
  /** The listed stores themselves, classes and values: the application's own even when a suite's `sandbox` names one. */
  readonly own: ReadonlySet<unknown>;
  /** The classes of the storage components, which are swapped with their driver. */
  readonly owned: ReadonlySet<Class>;
  /** What the caller of the build gave a stand-in for. */
  readonly standIns: ReadonlySet<Token>;
}

/** The components of the application that may inject a store: what its containers create, its model providers included. */
const componentsOf = (assembled: AssembledApplication): readonly Class[] => [
  // what only the stores were made of is created when something injects it
  ...usedComponentsOf({ ...assembled, modules: assembled.modules.filter((one) => !one.isLeftOut) }),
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
function refusalOf(by: string, { store, token }: Omit<OwnStoreUse, "by">): EvalStoreError {
  const contract = infrastructureContractOf(store);
  return new EvalStoreError({
    component: by,
    store: store.name,
    how:
      token === undefined
        ? `injects ${store.name}, a store of the application's, by its own class`
        : `injects ${tokenName(token)}, behind which the application lists its own ${store.name}`,
    ...(contract === undefined ? {} : { instead: `inject its contract, ${contract.name}` }),
  });
}

/** The store of the application's own that was found for a token: the class of a store, or the contract of a value. */
function ownStoreOf({ token, found }: FoundForToken, taken: TakenOut): Class | undefined {
  const contract = taken.behind.get(token);
  if (contract !== undefined) return contract;
  if (found.kind === "class") return isOwnStoreClass(found.cls) ? found.cls : undefined;
  // a value of a class is the instance's own part, or the caller's: a listed one is behind a token
  return token instanceof InjectionToken ? contractOfValue(found.value) : undefined;
}

/**
 * The options of a container of an eval's instance: it creates no store of the application's own and hands none out,
 * whoever asks and by whatever name — `EvalStoreError`. What the caller or the suite's `sandbox` puts in a store's place
 * is theirs, unless it is the listed store itself.
 */
export const guardedContainer = (
  options: ContainerOptions | undefined,
  taken: TakenOut,
): ContainerOptions => ({
  ...options,
  admits: (asked) => {
    options?.admits?.(asked);
    const { token, found, dependant, isGiven } = asked;
    if (isGiven && !taken.own.has(found.kind === "class" ? found.cls : found.value)) return;
    const store = ownStoreOf(asked, taken);
    if (store === undefined) return;
    throw refusalOf(dependant, token instanceof InjectionToken ? { store, token } : { store });
  },
});

/**
 * Throws `EvalStoreError` when a component of `assembled`, or what it is constructed with, takes a store by the store's own
 * class or by a token that one was behind. The storage components' own classes are no components: they go with their driver.
 */
function refuseOwnStores(
  assembled: AssembledApplication,
  { behind, owned, standIns }: TakenOut,
  components: readonly Class[] = componentsOf(assembled),
): void {
  const found = ownStoreUseOf(
    components.filter((cls) => !owned.has(cls)),
    assembled.modules.flatMap(({ providers }) => providers),
    { behind, isGone: isOwnStoreClass, isStore: isListedStore },
    standIns,
  );
  if (found !== undefined) throw refusalOf(found.by.name, found);
}

/** The same for what a suite brings to an instance made without it: its judges and its `sandbox` classes. */
export function refuseSuiteStores(
  assembled: AssembledApplication,
  taken: TakenOut,
  { judges, cases, sandbox }: Pick<EvalSuiteMeta, "judges" | "cases" | "sandbox">,
): void {
  const standIns = new Set([...taken.standIns, ...standInsOf(bindingsOf(sandbox))]);
  const brought = [
    ...judges,
    ...cases.flatMap((written) => written.judges ?? []),
    ...(sandbox ?? []).filter((one): one is Class => typeof one === "function"),
  ];
  refuseOwnStores(assembled, { ...taken, standIns }, brought);
}

/** The application's file store in memory where it listed one of its own: with none, files are kept inline and capped. */
const withFiles = (found: ProviderModule): ProviderModule =>
  found.declaredIn === "@Application" && found.isLeftOut !== true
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

/** The classes only the stores were constructed with, listed apart: created when something injects one, never at start. */
const leftOut = ({ name }: AssembledApplication, classes: Iterable<Class>): ProviderModule => ({
  owner: name,
  declaredIn: "@Application",
  providers: [...classes],
  isLeftOut: true,
});

/** An application as an eval's instance has it, and what was taken out of it. */
export interface WithoutStores {
  readonly assembled: AssembledApplication;
  readonly taken: TakenOut;
}

/**
 * `assembled` with none of the stores it lists; itself when it lists none. The classes in `owned` are the storage
 * components' (`isolatedAssembledOf` swaps those), `container` what the caller gives in the place of a class or a token.
 * Throws `EvalStoreError` when a component would still reach one.
 */
export function withoutListedStores(
  assembled: AssembledApplication,
  owned: ReadonlySet<Class> = new Set(),
  {
    overrides: values,
    replacements,
  }: Partial<Pick<ContainerOptions, "overrides" | "replacements">> = {},
): WithoutStores {
  const behind = new Map<Token, Class>();
  const parts = new Set<Class>();
  const leaving: Leaving = {
    tokens: behind,
    standInFor: (cls) => {
      parts.add(cls);
      return undefined;
    },
  };
  const isRemoved = (one: Provider | ServiceEntry): boolean => {
    const cls = classOf(one);
    return isListedStore(one) && !(cls !== undefined && owned.has(cls));
  };
  const without = (listed: readonly Provider[]): readonly Provider[] =>
    withoutProviders(listed, isRemoved, leaving);
  const removed = assembled.modules.flatMap(({ providers }) => providers).filter(isRemoved);
  const listed = removed.length === 0 ? assembled : withoutThem(assembled, without);
  const isolated =
    parts.size === 0
      ? listed
      : { ...listed, modules: [...listed.modules, leftOut(assembled, parts)] };
  const taken: TakenOut = {
    behind,
    own: new Set<unknown>([
      ...createdClassesOf(removed),
      ...removed.flatMap((one) =>
        typeof one === "object" && "useValue" in one ? [one.useValue] : [],
      ),
    ]),
    owned,
    standIns: standInsOf({ values, replacements }),
  };
  refuseOwnStores(isolated, taken);
  const hadFiles = removed.some((one) => contractOfProvider(one) === FileRepository);
  return {
    assembled: hadFiles ? { ...isolated, modules: isolated.modules.map(withFiles) } : isolated,
    taken,
  };
}
