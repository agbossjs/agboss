import { envOfProcess } from "../environments/define-env.js";
import type { SecretRef } from "../environments/env-ref.js";
import { variableOfSecretRef } from "../environments/secret.js";
import { stopComponents } from "../components/container/lifecycle.js";
import type { Clock } from "../infrastructure/clock.js";
import { clockOf } from "./application-container.js";
import type { AssembledApplication } from "./assemble.js";
import type { BuildApplicationOptions } from "./create-app.js";
import { overriddenProcessEnv, withEnvOverrides } from "./env-overrides.js";
import { referencesOf } from "./referenced-variables.js";
import { variableOfBinding } from "./secret-coordinates.js";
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
export interface ApplicationEnvOptions extends Pick<
  BuildApplicationOptions,
  "processEnv" | "secretsFetch"
> {
  /**
   * `"database"`: only the secrets the database's driver reads are fetched, so a role that may read nothing else is enough for a
   * migration. Default: every bound secret, as an instance.
   */
  readonly reads?: "database" | undefined;
}

/** `assembled` with the bindings the work reads and no other. */
function boundFor(
  assembled: AssembledApplication,
  reads: ApplicationEnvOptions["reads"],
): AssembledApplication {
  if (reads === undefined) return assembled;
  const owner = assembled.storage?.database?.cls.name;
  const read = new Set<unknown>(
    referencesOf(assembled)
      .filter((one) => one.owner === owner && one.path.startsWith(`${one.owner}.driver.`))
      .map((one) => variableOfSecretRef(one.reference as SecretRef)),
  );
  const secretBindings = assembled.secretBindings.filter((one) => read.has(variableOfBinding(one)));
  return { ...assembled, secretBindings };
}

/** The environment of `assembled`; a store that cannot give a secret, or a key it shares, fails here with nothing left to close. */
export async function openedApplicationEnv(
  assembled: AssembledApplication,
  options: ApplicationEnvOptions,
): Promise<ApplicationEnv> {
  assertBindingsUnambiguous(assembled);
  assertStorageKeysApart(assembled, overriddenProcessEnv(options, assembled.envOverrides));
  const {
    early,
    clock: started,
    rotation,
  } = await startedSecrets(boundFor(assembled, options.reads), options, undefined);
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

/** What `open` makes on `created`; a failure destroys what was made so far, the secrets' refresh with it. */
export async function openedOrStopped<T>(created: unknown[], open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (error) {
    // the failure is what the caller is told, not what stopping after it met
    await stopComponents(created).catch(() => undefined);
    throw error;
  }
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
