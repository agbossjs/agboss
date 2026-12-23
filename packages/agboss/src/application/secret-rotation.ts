import type { Clock } from "../infrastructure/clock.js";
import { SILENT_LOG, type FrameworkLog } from "../infrastructure/logger.js";
import { resolveReferences } from "../environments/define-env.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { Secret } from "../environments/secret.js";
import {
  SecretRotationManager,
  type SecretBinding,
  type SecretSourceProvider,
} from "../environments/secret-runtime.js";
import type { SecretDriver } from "../cloud/secret-driver.js";
import type { Milliseconds, Ttl } from "../units/index.js";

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
  readonly fetch: typeof fetch;
}

const isDriver = (source: SecretKeyBinding["source"]): source is SecretDriver => "create" in source;

/** A store as the manager asks it, and how often; a driver's settings are read from the process first. */
function storeOf(
  source: SecretKeyBinding["source"],
  options: SecretRotationOptions,
): { provider: SecretSourceProvider; interval: Milliseconds | Ttl.Forever | undefined } {
  if (!isDriver(source)) return { provider: source, interval: undefined };
  const settings = resolveReferences(
    { ...source.parameters, ...source.secrets },
    options.processEnv,
    `the secrets store ${source.describes}`,
  );
  const resolved = Object.fromEntries(
    Object.entries(settings).map(([name, value]) => [
      name,
      value instanceof Secret ? value.reveal() : typeof value === "string" ? value : undefined,
    ]),
  );
  const { clock, fetch, processEnv } = options;
  return {
    provider: source.create(resolved, { clock, fetch, environment: processEnv }),
    interval: source.refreshInterval,
  };
}

/** The manager's binding of one key: its store, its secret's id (an `env(…)` read now), key and version. */
function bindingOf(
  keyed: SecretKeyBinding,
  store: ReturnType<typeof storeOf>,
  options: SecretRotationOptions,
): SecretBinding {
  const { key, target } = keyed;
  const selector = typeof target === "object" && "secretId" in target ? target : undefined;
  const settings = resolveReferences(
    { secretId: selector === undefined ? target : selector.secretId },
    options.processEnv,
    `the secret of ${key}`,
  );
  return {
    key,
    provider: store.provider,
    secretId: settings.secretId as string,
    jsonKey: selector?.jsonKey,
    version: selector?.version,
    refreshInterval: store.interval,
  };
}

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
  const manager = new SecretRotationManager({
    clock: options.clock,
    fetch: options.fetch,
    log: {
      info: (code, message, subject) => sink.info(code, message, subject),
      warn: (code, message, subject) => sink.warn(code, message, subject),
      error: (code, message, subject) => sink.error(code, message, subject),
    },
  });
  const stores = new Map<SecretKeyBinding["source"], ReturnType<typeof storeOf>>();
  const bindings = new Map<SecretBinding, SecretKeyBinding>();
  try {
    for (const keyed of keys) {
      const store = stores.get(keyed.source) ?? storeOf(keyed.source, options);
      stores.set(keyed.source, store);
      bindings.set(bindingOf(keyed, store, options), keyed);
    }
    const held = await manager.start([...bindings.keys()]);
    const secrets = new Map<unknown, Secret>();
    for (const [binding, secret] of held) {
      const keyed = bindings.get(binding) as SecretKeyBinding;
      secrets.set(Reflect.get(keyed.contract, keyed.key), secret);
    }
    return {
      secrets,
      attach: (log) => {
        sink = log;
      },
      close: () => manager.close(),
    };
  } catch (error) {
    await manager.close();
    throw error;
  }
}
