import { amendedApplicationOf, type ApplicationOptions } from "../application/application.js";
import type { AssembledApplication } from "../application/assemble.js";
import { isolatedChildrenOf } from "../application/isolated-worker-rules.js";
import type { Class } from "../components/injection.js";
import { TestSetupError } from "./errors.js";
import { contractOfProvider, withInMemoryStores, withoutProviders } from "./in-memory-stores.js";
import { assertReplaceable } from "./test-stores.js";

/**
 * The application the proofs of a workflow with no test run on (#1625): the declared one with a store in memory in the
 * place of each listed one, as in a test (`in-memory-stores.ts`), and with none of its other infrastructure either. A test
 * chooses its stores, its clock and its log; nobody chose them for a proof, so no profile and no option brings them back.
 */

const isInfrastructure = (provider: Parameters<typeof contractOfProvider>[0]): boolean =>
  contractOfProvider(provider) !== undefined;

/** The options with no infrastructure of their own; an isolated child, which a process of its own runs, is refused. */
function detachedOptionsOf(
  given: ApplicationOptions,
  { placements }: { readonly placements: Parameters<typeof isolatedChildrenOf>[1] },
): ApplicationOptions {
  const [isolated] = isolatedChildrenOf(given, placements);
  if (isolated !== undefined)
    throw new TestSetupError({
      message: `${isolated.name} runs with ChildPlacement.IsolatedWorker, in a process of its own over a database the processes share: a proof with no test starts neither — write a test of the workflow and run the proof there`,
    });
  const { options } = withInMemoryStores(given);
  const { providers = [], services = [] } = options;
  return {
    ...options,
    // not even its settings: a proof judges the workflow, and `agboss check` the storage
    storage: undefined,
    providers: withoutProviders(providers, isInfrastructure),
    services: withoutProviders(services, isInfrastructure),
  };
}

/** The application as the proofs run it. */
export const detachedApplicationOf = (application: Class): Class =>
  amendedApplicationOf(application, detachedOptionsOf);

/** Refuses, before anything is constructed, an application one of whose components injects a store by its own class. */
export const assertDetached = (assembled: AssembledApplication): void => {
  assertReplaceable(assembled, new Set(), new Map(), "or write a test of the workflow");
};
