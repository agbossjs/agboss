import type { ApplicationOptions, AmendedProfiles } from "../application/application.js";
import type { AssembledApplication } from "../application/assemble.js";
import type { ApplicationAssembly } from "../application/assembly-options.js";
import { isolatedChildrenOf } from "../application/isolated-worker-rules.js";
import { depsOf } from "../components/container/container.js";
import { tokenName, type Class, type ServiceEntry, type Token } from "../components/injection.js";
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
const WAYS =
  'or run the test on the stores the application lists: storage: "listed" (or a profile that names the storage)';

/** What a connection is made from: the settings of the storage the application lists. */
const SETTINGS: ReadonlySet<unknown> = new Set(STORAGE_SETTINGS_TOKENS);

/** The first store, or class of the listed storage, one of `components` is constructed with by its own class. */
function ownStoreOf(
  components: ReadonlySet<Class>,
  gone: ReadonlySet<Class>,
  replaced: ReadonlyMap<Class, Class>,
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

const isReplaced = (replaced: ReadonlyMap<Class, Class>, dep: Token): boolean =>
  typeof dep === "function" && replaced.has(dep);

/** Refuses an application one of whose components injects, by its own class, a store that is not there in a test. */
function assertReplaceable(
  assembled: AssembledApplication,
  { gone, behind }: Omit<ReplacedStores, "options">,
  replaced: ReadonlyMap<Class, Class>,
  ways: string,
): void {
  const used = new Set([
    ...usedComponentsOf(assembled),
    // its guardrails, judges, interceptors and channels too; no model provider: a test calls no model of its own
    ...assembled.workflows
      .flatMap((one) => one.components ?? [])
      .filter((cls) => !isModelProviderClass(cls)),
  ]);
  for (const by of new Set([...used, ...reachedBy([...used], replaced)]))
    for (const dep of replaced.has(by) ? [] : depsOf(by)) {
      const served = isReplaced(replaced, dep) ? undefined : behind.get(dep);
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

/** A test's stores: fresh ones in memory in the place of every listed one, unless it asks for the listed. */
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
  let isKept = false;
  const amend: ApplicationAssembly["amend"] = (written, profiles) => {
    isKept = profiles.isStorageChosen;
    const replaced = withInMemoryStores(written, isKept);
    if (replaced.options !== written) assertNoIsolatedChild(written, profiles, only);
    taken = replaced;
    return replaced.options;
  };
  return {
    assembly: { amend },
    checked: (assembled) => {
      const own = restricted(assembled);
      // the storage a profile names provides its own stores: a component may inject one
      if (isKept) return own;
      const { replacements } = bindingsOf(options.services);
      const ways = `give the test a stand-in, services: [Fake], ${WAYS}`;
      assertReplaceable(own, taken, replacements, ways);
      return own;
    },
  };
}
