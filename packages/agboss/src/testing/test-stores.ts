import type { ApplicationOptions, AmendedProfiles } from "../application/application.js";
import type { AssembledApplication } from "../application/assemble.js";
import type { ApplicationAssembly } from "../application/assembly-options.js";
import { isolatedChildrenOf } from "../application/isolated-worker-rules.js";
import { depsOf } from "../components/container/container.js";
import { implementsContract } from "../components/container/registrations.js";
import {
  isClassProvider,
  tokenName,
  type Class,
  type Provider,
  type ServiceEntry,
  type Token,
} from "../components/injection.js";
import { infrastructureContractOf } from "../infrastructure/contracts.js";
import { isModelProviderClass } from "../models/model-provider.decorator.js";
import { STORAGE_SETTINGS_TOKENS } from "../storage/settings.js";
import { TestSetupError } from "./errors.js";
import {
  isListedStore,
  reachedBy,
  withInMemoryStores,
  type ReplacedStores,
} from "./in-memory-stores.js";
import { onlyWorkflows } from "./only-workflows.js";
import { bindingsOf } from "./services.js";
import { usedComponentsOf } from "./workflow-parts.js";

/** What a test says of its stores. */
interface TestStoreOptions {
  readonly storage?: "listed" | undefined;
  readonly only?: readonly Class[] | undefined;
  readonly services?: readonly ServiceEntry[] | undefined;
}

/** How a refusal ends: the ways to say what the test runs on. */
const WAYS = 'or run the test on the stores the application lists: storage: "listed"';

/** What a connection is made from: the settings of the storage the application lists. */
const SETTINGS: ReadonlySet<unknown> = new Set(STORAGE_SETTINGS_TOKENS);

/** What the test gives a stand-in for: a class it is created instead of, a token it gives a value. */
type StandIns = Pick<ReadonlySet<Token>, "has">;

/** The first store, or class of the listed storage, one of `components` is constructed with by its own class. */
function ownStoreOf(
  components: ReadonlySet<Class>,
  gone: ReadonlySet<Class>,
  replaced: StandIns,
): { readonly by: Class; readonly store: Class } | undefined {
  const isGone = (dep: Class): boolean =>
    gone.has(dep) ||
    depsOf(dep).some((one) => SETTINGS.has(one)) ||
    (isListedStore(dep) && infrastructureContractOf(dep) !== dep);
  // a store that is still listed is the test's own: the temporary file its isolated children share
  const created = [...components].filter((one) => !replaced.has(one) && !isListedStore(one));
  for (const by of new Set([...created, ...reachedBy(created, replaced)]))
    for (const dep of depsOf(by))
      if (typeof dep === "function" && !replaced.has(dep) && isGone(dep)) return { by, store: dep };
  return undefined;
}

/**
 * `components` and what the container creates for them out of the listed `providers`: the class behind a port, a base class or a
 * token they inject, what that one injects, and so on. What a stand-in takes the place of is not followed.
 */
function servedTo(
  components: Iterable<Class>,
  providers: readonly Provider[],
  replaced: StandIns,
): ReadonlySet<Class> {
  const served = new Set(components);
  const servedFor = (dep: Token): readonly Class[] =>
    providers.flatMap((one): readonly Class[] => {
      if (typeof one !== "function")
        return isClassProvider(one) && one.provide === dep ? [one.useClass] : [];
      return typeof dep === "function" && implementsContract(one, dep) ? [one] : [];
    });
  // a set hands out what is added while it is read
  for (const cls of served)
    for (const dep of depsOf(cls)) {
      if (replaced.has(dep)) continue;
      for (const one of [...(typeof dep === "function" ? [dep] : []), ...servedFor(dep)])
        if (!replaced.has(one)) served.add(one);
    }
  return served;
}

/** Refuses an application one of whose components injects, by its own class, a store that is not there in a test. */
function assertReplaceable(
  assembled: AssembledApplication,
  { gone, behind }: Omit<ReplacedStores, "options">,
  replaced: StandIns,
  ways: string,
): void {
  const modules = assembled.modules.filter(({ isLeftOut }) => isLeftOut !== true);
  const created = [
    ...usedComponentsOf({ ...assembled, modules }),
    // its guardrails, judges, interceptors and channels too; no model provider: a test calls no model of its own
    ...assembled.workflows
      .flatMap((one) => one.components ?? [])
      .filter((cls) => !isModelProviderClass(cls)),
  ];
  // a workflow that is left out lists what one of the test may inject
  const listed = assembled.modules.flatMap(({ providers }) => providers);
  const used = servedTo(created, listed, replaced);
  for (const by of new Set([...used, ...reachedBy([...used], replaced)]))
    for (const dep of replaced.has(by) ? [] : depsOf(by)) {
      const served = replaced.has(dep) ? undefined : behind.get(dep);
      if (served !== undefined)
        throw new TestSetupError({
          message: `${by.name} injects ${tokenName(dep)}, which the application serves with ${served.name}, of its stores: nothing in memory stands in for it — ${ways}`,
        });
    }
  const found = ownStoreOf(used, gone, replaced);
  if (found === undefined) return;
  const { by, store } = found;
  const contract = infrastructureContractOf(store);
  const instead = contract === undefined ? "" : `inject its contract, ${contract.name}, `;
  throw new TestSetupError({
    message: `${by.name} injects ${store.name}, of the application's stores, by its own class: nothing in memory stands in for that class — ${instead}${ways}`,
  });
}

/** Refuses the children an own process runs: it would open the listed database itself. */
function assertNoIsolatedChild(
  options: ApplicationOptions,
  { placements }: AmendedProfiles,
  only: readonly Class[] | undefined,
): void {
  const [isolated] = isolatedChildrenOf(
    { ...options, workflows: only ?? options.workflows },
    placements,
  );
  if (isolated === undefined) return;
  throw new TestSetupError({
    message: `${isolated.name} runs with ChildPlacement.IsolatedWorker, in a process of its own, which opens the stores the application lists and no other — give the child another placement in the test's profile, ${WAYS}`,
  });
}

/** The applications whose stores are a test's already. */
const ownStores = new WeakSet<Class>();

/** `application`, made for a test with the stores it is to run on: none of them is replaced. */
export function withOwnStores(application: Class): Class {
  ownStores.add(application);
  return application;
}

/** The stores of one test: what changes of the assembly, and the application of the test, checked before anything is constructed. */
export interface TestStores {
  readonly assembly: Pick<ApplicationAssembly, "amend">;
  readonly checked: (assembled: AssembledApplication) => AssembledApplication;
}

/** A test's stores: fresh ones in memory in the place of every listed one, unless it asks for the listed; no profile does (#1625): one that names a storage is prod's as often as not. */
export function testStoresOf(application: Class, options: TestStoreOptions): TestStores {
  const asked: unknown = ownStores.has(application) ? "listed" : options.storage;
  const { only } = options;
  const restricted = (assembled: AssembledApplication): AssembledApplication =>
    only === undefined ? assembled : onlyWorkflows(assembled, only);
  if (asked === "listed") return { assembly: {}, checked: restricted };
  if (asked !== undefined)
    throw new TestSetupError({
      message: `storage: ${JSON.stringify(asked)} — a test runs on stores in memory, or on the ones the application lists: storage: "listed"`,
    });
  let taken: Omit<ReplacedStores, "options"> = { gone: new Set(), behind: new Map() };
  const amend: ApplicationAssembly["amend"] = (written, profiles) => {
    const replaced = withInMemoryStores(written);
    if (replaced.options !== written) assertNoIsolatedChild(written, profiles, only);
    taken = replaced;
    return replaced.options;
  };
  return {
    assembly: { amend },
    checked: (assembled) => {
      const own = restricted(assembled);
      const { replacements, values } = bindingsOf(options.services);
      const replaced = new Set<Token>([...replacements.keys(), ...values.keys()]);
      const ways = `give the test a stand-in, services: [Fake], ${WAYS}`;
      assertReplaceable(own, taken, replaced, ways);
      return own;
    },
  };
}
