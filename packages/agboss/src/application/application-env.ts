import { envOfProcess } from "../environments/define-env.js";
import { stopComponents } from "../components/container/lifecycle.js";
import type { Clock } from "../infrastructure/clock.js";
import { clockOf } from "./application-container.js";
import type { AssembledApplication } from "./assemble.js";
import type { BuildApplicationOptions } from "./create-app.js";
import { overriddenProcessEnv, withEnvOverrides } from "./env-overrides.js";
import { startedSecrets } from "./secret-rotation.js";
import { assertBindingsUnambiguous, assertStorageKeysApart } from "./storage-secret-sharing.js";

/**
 * The environment of what opens an application's stores without starting it (#1619): a migration, the execution history or
 * streams, a knowledge base's index. It is an instance's: the process's variables, the selected profiles' `configureEnv` over
 * them, and the secrets a cloud store holds, fetched fail-closed — so a command never opens another database than the application
 * does because a variable of the shell is stale.
 */
export interface ApplicationEnv {
  /** What every reference is read from. */
  readonly processEnv: NodeJS.ProcessEnv;
  /** The values of a `defineEnv`. */
  readonly envOf: ReturnType<typeof envOfProcess>;
  /** The application's clock. */
  readonly clock: Clock;
  /** What was made for it: destroyed after everything that reads it. */
  readonly created: unknown[];
}

/** Where the environment is read from, and the stores' transport (default: the global `fetch`). */
export type ApplicationEnvOptions = Pick<BuildApplicationOptions, "processEnv" | "secretsFetch">;

/** The environment of `assembled`; a store that cannot give a secret, or a key it shares, fails here with nothing left to close. */
export async function openedApplicationEnv(
  assembled: AssembledApplication,
  options: ApplicationEnvOptions,
): Promise<ApplicationEnv> {
  assertBindingsUnambiguous(assembled);
  assertStorageKeysApart(assembled, overriddenProcessEnv(options, assembled.envOverrides));
  const { early, clock: started, rotation } = await startedSecrets(assembled, options, undefined);
  const created: unknown[] = [...early];
  if (rotation !== undefined) created.push({ onDestroy: () => rotation.close() });
  const onCreate = (instance: unknown): void => {
    created.push(instance);
  };
  const clock = started ?? clockOf(assembled.modules, { onCreate });
  const env = withEnvOverrides(options, assembled.envOverrides, rotation?.secrets).processEnv;
  const processEnv = env ?? process.env;
  return { processEnv, envOf: envOfProcess(processEnv), clock, created };
}

/** `work` on the environment of `assembled`, which ends with it. */
export async function withApplicationEnv<T>(
  assembled: AssembledApplication,
  options: ApplicationEnvOptions,
  work: (processEnv: NodeJS.ProcessEnv, envOf: ApplicationEnv["envOf"]) => Promise<T>,
): Promise<T> {
  const { processEnv, envOf, created } = await openedApplicationEnv(assembled, options);
  try {
    return await work(processEnv, envOf);
  } finally {
    await stopComponents(created);
  }
}
