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
}

/** The test's container options with the hooks' look at each instance after the mocks' own. */
export const hooked = (container: ContainerOptions, hooks: EnvironmentHooks): ContainerOptions => ({
  ...container,
  onCreate: (instance) => {
    container.onCreate?.(instance);
    hooks.onCreate?.(instance);
  },
});
