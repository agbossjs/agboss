import type { BuildOptions } from "../app/app-deps.js";
import { stopComponents } from "../components/container/lifecycle.js";
import { clockOf } from "./application-container.js";
import { overriddenProcessEnv } from "./env-overrides.js";
import type { Clock } from "../infrastructure/clock.js";
import { SILENT_LOG, type FrameworkLog } from "../infrastructure/logger.js";
import type { AssembledApplication } from "./assemble.js";
import { bindingOf, storeOf } from "./secret-store-bindings.js";
import { sealingVariablesOf } from "./storage-rotating-secrets.js";
import { assertSealingValuesApart } from "./storage-secret-values.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import type { Secret } from "../environments/secret.js";
import { SecretRotationManager, type SecretBinding } from "../environments/secret-runtime.js";

/**
 * The secrets a cloud store holds, for one application instance (#1619): each store's settings read from the process,
 * its secrets fetched fail-closed, and one live `Secret` per bound key to stand in for the process variable.
 */

/** What the instance keeps of its rotating secrets. */
export interface SecretRotation {
  /** The live secret of each bound key, by the reference of the `defineEnv` it stands in for. */
  readonly secrets: ReadonlyMap<unknown, Secret>;
  /** Where refresh warnings go once the instance's log exists. */
  attach(log: FrameworkLog): void;
  close(): Promise<void>;
}

export interface SecretRotationOptions {
  readonly clock: Clock;
  /** The variables the stores' settings are read from. */
  readonly processEnv: NodeJS.ProcessEnv;
  /** The stores' own transport: never a model provider's (a test's stub of those sees no credential traffic). */
  readonly fetch: typeof fetch;
  /** The variables of the keys stored data is sealed under: pinned, so never asked again whatever their interval. */
  readonly sealing?: ReadonlySet<string>;
}

/** A log that hands each line to the log of the moment. */
const forwarding = (sinkOf: () => FrameworkLog): FrameworkLog => ({
  info: (...line) =>
    // Stryker disable next-line BlockStatement: SecretRotationManager never calls log.info
    {
      // Stryker disable next-line CallExpression: SecretRotationManager never calls log.info
      sinkOf().info(...line);
    },
  warn: (...line) => {
    sinkOf().warn(...line);
  },
  error: (...line) =>
    // Stryker disable next-line BlockStatement: SecretRotationManager never calls log.error
    {
      // Stryker disable next-line CallExpression: SecretRotationManager never calls log.error
      sinkOf().error(...line);
    },
});

/**
 * Fetches every bound secret; none when nothing is bound. A store that cannot be reached, a secret it does not have
 * and a setting that is not set all fail here, before anything of the application starts.
 */
export async function startSecretRotation(
  keys: readonly SecretKeyBinding[],
  options: SecretRotationOptions,
): Promise<SecretRotation | undefined> {
  if (keys.length === 0) return undefined;
  let sink: FrameworkLog = SILENT_LOG;
  const stop = new AbortController();
  const manager = new SecretRotationManager({
    clock: options.clock,
    fetch: options.fetch,
    log: forwarding(() => sink),
  });
  const withSignal = { ...options, signal: stop.signal };
  const stores = new Map<SecretKeyBinding["source"], ReturnType<typeof storeOf>>();
  const bindings = new Map<SecretBinding, SecretKeyBinding>();
  try {
    for (const keyed of keys) {
      const store = stores.get(keyed.source) ?? storeOf(keyed.source, withSignal);
      stores.set(keyed.source, store);
      bindings.set(bindingOf(keyed, store, options), keyed);
    }
    const held = await manager.start([...bindings.keys()]);
    const secrets = new Map<unknown, Secret>();
    for (const [binding, secret] of held) {
      const keyed = bindings.get(binding);
      if (keyed !== undefined) secrets.set(Reflect.get(keyed.contract, keyed.key), secret);
    }
    return {
      secrets,
      attach: (log) => {
        sink = log;
      },
      close: () => {
        stop.abort();
        return manager.close();
      },
    };
  } catch (error) {
    stop.abort();
    await manager.close();
    throw error;
  }
}

/** What an instance's secrets start with. */
export interface SecretStart {
  /** What the container made for the Clock, before the instance: destroyed with it, or here when the start fails. */
  readonly early: unknown[];
  readonly clock: Clock | undefined;
  readonly rotation: SecretRotation | undefined;
}

/** The secrets of an instance, fetched before anything of it starts (#1619): a failure here leaves nothing to close. */
export async function startedSecrets(
  assembled: AssembledApplication,
  options: BuildOptions,
  given: Clock | undefined,
): Promise<SecretStart> {
  const bindings = options.cloudSecrets === false ? [] : assembled.secretBindings;
  if (bindings.length === 0) return { early: [], clock: given, rotation: undefined };
  const early: unknown[] = [];
  const onCreate = (instance: unknown): void => {
    early.push(instance);
    options.container?.onCreate?.(instance);
  };
  // the refresh runs on the application's own Clock, so it is made now (once: the instance is built on it)
  const clock = given ?? clockOf(assembled.modules, { ...options.container, onCreate });
  try {
    const processEnv = overriddenProcessEnv(options, assembled.envOverrides);
    const rotation = await startSecretRotation(bindings, {
      clock,
      processEnv,
      fetch: options.secretsFetch ?? globalThis.fetch,
      sealing: sealingVariablesOf(assembled),
    });
    try {
      // Stryker disable next-line OptionalChaining: bindings is non-empty here so startSecretRotation never returns undefined
      assertSealingValuesApart(assembled, rotation?.secrets ?? new Map(), processEnv);
    } catch (error) {
      // Stryker disable next-line OptionalChaining: bindings is non-empty here so startSecretRotation never returns undefined
      await rotation?.close();
      throw error;
    }
    return { early, clock, rotation };
  } catch (error) {
    // what the container made for the Clock is destroyed: nothing else holds it
    await stopComponents(early).catch(() => undefined);
    throw error;
  }
}
