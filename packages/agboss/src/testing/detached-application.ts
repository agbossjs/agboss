import { amendedApplicationOf, type ApplicationOptions } from "../application/application.js";
import { isolatedChildrenOf } from "../application/isolated-worker-rules.js";
import type { Class } from "../components/injection.js";
import { TestSetupError } from "./errors.js";
import { contractOfProvider, withoutProviders } from "./in-memory-stores.js";
import { withOwnStores } from "./test-stores.js";

/**
 * The application the proofs of a workflow with no test run on (#1625): the declared one with none of its
 * infrastructure. `testWith` replaces the stores and keeps the clock and the log, because a test chooses them; nobody
 * chose them for a proof, so no profile and no option brings any of it back. It is taken out before anything is
 * assembled or constructed, found by the contract it extends (`in-memory-stores.ts`), never by a list of names: each
 * contract is then its built-in in-memory default.
 */

const isInfrastructure = (provider: Parameters<typeof contractOfProvider>[0]): boolean =>
  contractOfProvider(provider) !== undefined;

/** The options with no infrastructure and `storage` for the declared one; an isolated child, which a process of its own runs, is refused. */
const detachedOptionsOf =
  (storage: Class | undefined) =>
  (
    options: ApplicationOptions,
    { placements }: { readonly placements: Parameters<typeof isolatedChildrenOf>[1] },
  ): ApplicationOptions => {
    const [isolated] = isolatedChildrenOf(options, placements);
    if (isolated !== undefined)
      throw new TestSetupError({
        message: `${isolated.name} runs with ChildPlacement.IsolatedWorker, in a process of its own over a database the processes share: a proof with no test starts neither — write a test of the workflow and run the proof there`,
      });
    const { providers = [], services = [] } = options;
    return {
      ...options,
      // not even the settings of the declared one: a proof judges the workflow, and `agboss check` the storage
      storage,
      providers: withoutProviders(providers, isInfrastructure),
      services: withoutProviders(services, isInfrastructure),
    };
  };

/** The application as the proofs run it, its rows in `storage`: the built-in stores in memory when undefined. */
export const detachedApplicationOf = (application: Class, storage?: Class): Class =>
  withOwnStores(amendedApplicationOf(application, detachedOptionsOf(storage)));
