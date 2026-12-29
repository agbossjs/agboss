import type { AssembledApplication } from "../application/assemble.js";
import type { ContainerOptions } from "../components/container/container.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";

/**
 * What the core's own test tools (#1623: the path fuzzer) add to a test's
 * environment: a look at every instance its containers create, and observers of every execution.
 * Internal: not an option of `testWith`.
 */
export interface EnvironmentHooks {
  readonly onCreate?: (instance: unknown) => void;
  readonly observers?: readonly ExecutionObserver[];
  /** The application is made by the test itself (`testModule`): it has no profiles, the run's is not for it. */
  readonly isModule?: boolean;
  /** The assembly the test runs on, from the one it gave, before anything is constructed; what it throws ends the opening (#1609). */
  readonly assembled?: (assembled: AssembledApplication) => AssembledApplication;
  /** The container's options from the test's own (#1609). */
  readonly container?: (options: ContainerOptions) => ContainerOptions;
}

/** The test's container options with the hooks' look at each instance after the mocks' own, then as the hooks change them. */
export const hooked = (container: ContainerOptions, hooks: EnvironmentHooks): ContainerOptions => {
  const watched: ContainerOptions = {
    ...container,
    onCreate: (instance) => {
      container.onCreate?.(instance);
      hooks.onCreate?.(instance);
    },
  };
  return hooks.container?.(watched) ?? watched;
};
