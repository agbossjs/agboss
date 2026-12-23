import type { Clock } from "../infrastructure/clock.js";
import { SILENT_LOG, type FrameworkLog } from "../infrastructure/logger.js";
import { resolveReferences } from "../environments/define-env.js";
import { invalidValueError } from "../environments/environment-rules.js";
import type { SecretRef } from "../environments/env-ref.js";
import { variableOfSecretRef } from "../environments/secret.js";
import { VariableReference } from "../environments/variables.js";
import type { AssembledApplication } from "./assemble.js";
import { coordinateOf, selectorOf } from "./secret-coordinates.js";
import { referencesOf } from "./referenced-variables.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { Secret } from "../environments/secret.js";
import {
  SecretRotationManager,
  type SecretBinding,
  type SecretSourceProvider,
} from "../environments/secret-runtime.js";
import type { RefreshInterval, SecretDriver } from "../cloud/secret-driver.js";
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
  /** The stores' own transport: never a model provider's (a test's stub of those sees no credential traffic). */
  readonly fetch: typeof fetch;
}

/** What the stores are made with besides the options: the signal that stops their requests when the application closes. */
type StoreSignal = { readonly signal: AbortSignal };

const isDriver = (source: SecretKeyBinding["source"]): source is SecretDriver => "create" in source;

/** A store as the manager asks it, and how often; a driver's settings are read from the process first. */
function storeOf(
  source: SecretKeyBinding["source"],
  options: SecretRotationOptions & StoreSignal,
): { provider: SecretSourceProvider; interval: RefreshInterval | undefined } {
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
    provider: source.create(resolved, {
      clock,
      fetch,
      environment: processEnv,
      signal: options.signal,
    }),
    interval: source.refreshInterval,
  };
}

/** An interval as the manager takes it: a variable it names is read now, and an unset one fails the start naming it. */
function intervalOf(
  given: RefreshInterval | undefined,
  options: SecretRotationOptions,
): Milliseconds | Ttl.Forever | undefined {
  if (given === undefined || typeof given !== "object") return given;
  const { interval } = resolveReferences(
    { interval: given },
    options.processEnv,
    "a secrets refresh interval",
  );
  return interval as Milliseconds | Ttl.Forever;
}

/** The manager's binding of one key: its store, its secret's id (an `env(…)` read now), key and version. */
function bindingOf(
  keyed: SecretKeyBinding,
  store: ReturnType<typeof storeOf>,
  options: SecretRotationOptions,
): SecretBinding {
  const { key, target } = keyed;
  const selector = selectorOf(target);
  if (
    selector?.versionId !== undefined &&
    "create" in keyed.source &&
    keyed.source.supportsVersionId !== true
  )
    throw invalidValueError(
      key +
        ": " +
        keyed.source.describes +
        " takes no versionId (only AWS Secrets Manager does): a version it does not read would pin nothing",
    );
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
    versionId: selector?.versionId,
    refreshInterval: intervalOf(keyed.refreshInterval ?? store.interval, options),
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
  const stop = new AbortController();
  const manager = new SecretRotationManager({
    clock: options.clock,
    fetch: options.fetch,
    log: {
      info: (code, message, subject) => sink.info(code, message, subject),
      warn: (code, message, subject) => sink.warn(code, message, subject),
      error: (code, message, subject) => sink.error(code, message, subject),
    },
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
      const keyed = bindings.get(binding) as SecretKeyBinding;
      secrets.set(Reflect.get(keyed.contract, keyed.key), secret);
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

/**
 * A variable a store holds is one secret for every reader (#1619): the framework reads some keys by the variable's name
 * and the rest by their reference, so the same name bound twice to different secrets, or bound and also read from the
 * process by another reference, would give two readers two values. Refused at the start, naming the variable and the
 * keys, never a value.
 */
export function assertBindingsUnambiguous(assembled: AssembledApplication): void {
  const bound = assembled.secretBindings;
  const byVariable = new Map<string, SecretKeyBinding[]>();
  for (const keyed of bound) {
    const variable = variableOfSecretRef(Reflect.get(keyed.contract, keyed.key) as SecretRef);
    byVariable.set(variable, [...(byVariable.get(variable) ?? []), keyed]);
  }
  const refs = new Set(bound.map((keyed) => Reflect.get(keyed.contract, keyed.key) as unknown));
  const others = referencesOf(assembled);
  for (const [variable, keyed] of byVariable) {
    const keys = keyed.map((one) => one.key).join(", ");
    if (new Set(keyed.map((one) => coordinateOf(one))).size > 1)
      throw invalidValueError(
        variable + " is bound to two different secrets (" + keys + "): one variable is one secret",
      );
    const stray = others.find(
      (found) =>
        !refs.has(found.reference) &&
        (found.reference instanceof VariableReference
          ? found.reference.variable
          : variableOfSecretRef(found.reference as SecretRef)) === variable,
    );
    if (stray !== undefined)
      throw invalidValueError(
        variable +
          " is bound to a secrets store (" +
          keys +
          ") and also read from the process by " +
          stray.path +
          ": bind every reader or none",
      );
  }
}
