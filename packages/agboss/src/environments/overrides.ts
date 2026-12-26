import type { RefreshInterval, SecretDriver } from "../cloud/secret-driver.js";
import type { Milliseconds } from "../units/index.js";
import type { TextSetting } from "../models/model-driver.js";
import type { EnvContract, OptionalSecretRef, SecretRef } from "./env-ref.js";
import type { SecretSourceProvider } from "./secret-runtime.js";
import {
  isResolvedSecret,
  OptionalSecretReference,
  resolvedSecret,
  Secret,
  variableOfSecret,
} from "./secret.js";
import { VariablePresence, VariableReference } from "./variables.js";

/**
 * The `configureEnv` values of an instance (#1324b): they ride on its `processEnv`, keyed by the
 * reference they stand in for, so every reader of a reference — a `defineEnv`'s `deps: [appEnv]`, a
 * storage driver's, a model provider's, the mesh's, an A2A agent's, an MCP server's option — sees the
 * same value and never the variable's default behind the override's back.
 */

/** What an override can break, collected like `resolveEnv`'s own problems. */
export interface OverrideProblems {
  readonly missing: string[];
  readonly invalid: string[];
}

/** Values given in place of the process's, per key (a test's, a profile's). */
export interface EnvOverrides<TContract extends EnvContract> {
  readonly contract: TContract;
  readonly values: Readonly<Partial<Record<keyof TContract & string, unknown>>>;
}

const OVERRIDES = Symbol.for("agboss.environments.overrides");

/** The `configureEnv` values a process-variable map carries, by the reference they stand in for. */
export const overridesOf = (
  processEnv: NodeJS.ProcessEnv,
): ReadonlyMap<unknown, unknown> | undefined =>
  (processEnv as { readonly [OVERRIDES]?: ReadonlyMap<unknown, unknown> })[OVERRIDES];

/**
 * A copy of `processEnv` that carries `overrides` (and `extra`: values by reference, the live secrets of a cloud
 * store, #1619); `processEnv` itself when they name nothing.
 */
export function processEnvWith(
  processEnv: NodeJS.ProcessEnv,
  overrides: readonly EnvOverrides<EnvContract>[],
  extra: ReadonlyMap<unknown, unknown> = new Map(),
): NodeJS.ProcessEnv {
  const byReference = new Map<unknown, unknown>(extra);
  for (const { contract, values } of overrides)
    for (const [key, value] of Object.entries(values))
      if (Object.hasOwn(contract, key)) byReference.set(contract[key], value);
  if (byReference.size === 0) return processEnv;
  const carried: NodeJS.ProcessEnv = { ...processEnv };
  // the framework reads a few keys (the storage's, the PII policies') by variable name from this very object: a variable a
  // cloud store holds is the value it had at the start there, never the process's own (#1619; those keys are pinned)
  for (const [reference, value] of extra) {
    const variable = secretVariableOf(reference);
    if (variable !== undefined && value instanceof Secret && isResolvedSecret(value))
      carried[variable] = value.reveal();
  }
  Object.defineProperty(carried, OVERRIDES, { value: byReference });
  return carried;
}

/** The variable of a secret reference; none for any other. */
const secretVariableOf = (reference: unknown): string | undefined =>
  reference instanceof Secret || reference instanceof OptionalSecretReference
    ? variableOfAny(reference)
    : undefined;

const variableOfAny = (ref: Secret | OptionalSecretReference): string =>
  ref instanceof OptionalSecretReference ? ref.variable : variableOfSecret(ref);

/** An override of a secret key: a non-empty text becomes a `Secret`; nothing is a missing variable. */
function secretOverride(
  ref: Secret | OptionalSecretReference,
  value: unknown,
  key: string,
  problems: OverrideProblems,
): unknown {
  if (typeof value === "string" && value !== "") return resolvedSecret("(override)", value);
  if (value instanceof Secret && isResolvedSecret(value)) return value;
  if (ref instanceof OptionalSecretReference && (value === undefined || value === ""))
    return undefined;
  problems.missing.push(`${variableOfAny(ref)} has no value (${key})`);
  return undefined;
}

/** An override of a value key: none for a required key is a missing variable; a text is parsed. */
function variableOverride(
  ref: VariableReference,
  value: unknown,
  key: string,
  problems: OverrideProblems,
): unknown {
  const required = ref.fallback === undefined && ref.presence === VariablePresence.Required;
  if (value === undefined && required)
    problems.missing.push(`${ref.variable} has no value (${key})`);
  if (typeof value !== "string" || ref.parser === undefined) return value;
  const parsed = ref.parser(value);
  if (parsed === undefined)
    problems.invalid.push(`${ref.variable} is not ${ref.expected ?? "valid"} (${key})`);
  return parsed;
}

/**
 * An override as the value of its key: never a quiet default (an empty secret, a missing value for a
 * required key is a missing variable), a text for a typed value is parsed.
 */
export function overriddenOf(
  ref: unknown,
  value: unknown,
  key: string,
  problems: OverrideProblems,
): unknown {
  if (ref instanceof Secret || ref instanceof OptionalSecretReference)
    return secretOverride(ref, value, key, problems);
  return ref instanceof VariableReference ? variableOverride(ref, value, key, problems) : value;
}

/** Where a secret is: its id in the store, a key of its JSON payload, a version (an AWS stage, a GCP or Vault version). */
export interface SecretFieldSelector {
  readonly secretId: TextSetting;
  /** The property of a JSON object payload the secret is (`{ "password": "…" }`). */
  readonly jsonKey?: string;
  /** A name or number the store resolves: an AWS version stage, a Google or Vault version. Only a number a store pins is immutable. */
  readonly version?: string;
  /** An exact, immutable version (AWS `VersionId`): the pin a key that seals stored data takes. */
  readonly versionId?: string;
}

/** A secret's place: its id, or a selector. */
export type SecretBindingTarget = TextSetting | SecretFieldSelector;

/** The secrets of one `defineEnv` a cloud store holds under a profile (#1619), as `configureSecrets` returns them. */
export interface SecretOverrides<TContract extends EnvContract = EnvContract> {
  readonly contract: TContract;
  readonly source: SecretDriver | SecretSourceProvider;
  readonly bindings: Readonly<Record<string, SecretBindingTarget>>;
  /** How often the store is asked again; over the store's own (a driver's `refreshInterval`). `Ttl.Forever` never. */
  readonly refreshInterval?: RefreshInterval | undefined;
  /** How long one fetch may take (`SecretsOptions.timeout`). */
  readonly timeout?: Milliseconds | undefined;
}

/** What else `configureSecrets` takes. */
export interface SecretsOptions {
  /** Over the driver's own; for a custom store, which has none, the way to ask it again (its leases' ttl may ask sooner). */
  readonly refreshInterval?: RefreshInterval;
  /**
   * How long one fetch of a secret may take, its login included, at the start and at each refresh: past it the store has failed.
   * Default ten seconds for a store of your own (a `SecretSourceProvider`); a driver bounds each of its requests itself (its own
   * `timeout`), so for one this is a bound over them all and there is none by default.
   */
  readonly timeout?: Milliseconds;
}

/**
 * `configureSecrets(appEnv, VaultSecretProvider({ … }), { apiKey: { secretId: "agboss/llm", jsonKey: "key" } })`: the
 * secrets of `appEnv` that `source` holds, in `defineConfig({ secrets })` or `@Application({ secrets })`. The
 * application fetches them when it starts, fail-closed, and keeps them fresh while it runs; a key bound here is not
 * read from its process variable. `secret.reveal()` stays synchronous.
 */
export function configureSecrets<TContract extends EnvContract>(
  contract: TContract,
  source: SecretDriver | SecretSourceProvider,
  bindings: {
    readonly [
      K in keyof TContract & string as TContract[K] extends SecretRef | OptionalSecretRef
        ? K
        : never
    ]?: SecretBindingTarget;
  },
  options: SecretsOptions = {},
): SecretOverrides<TContract> {
  const given: Readonly<Record<string, SecretBindingTarget | undefined>> = bindings;
  const bound = Object.entries(given).filter(
    (entry): entry is [string, SecretBindingTarget] => entry[1] !== undefined,
  );
  return Object.freeze({
    contract,
    source,
    bindings: Object.freeze(Object.fromEntries(bound)),
    refreshInterval: options.refreshInterval,
    timeout: options.timeout,
  });
}

/** How an instance reaches the stores its secrets are in. */
export interface SecretStoreOptions {
  /**
   * The raw HTTP client of the cloud secret stores (#1619; default: global fetch). Never `providerFetch`: a test's stub of
   * the model providers must not see credential traffic.
   */
  readonly secretsFetch?: typeof fetch;
  /**
   * Whether the secrets `configureSecrets` binds are fetched from their stores (default true). `testWith` and the test
   * builders say false unless the test opts in: a test reads the process and calls no cloud.
   */
  readonly cloudSecrets?: boolean;
}

/** One key of a `defineEnv` and where its secret is: what the start of the application fetches. */
export interface SecretKeyBinding {
  readonly contract: EnvContract;
  readonly key: string;
  readonly source: SecretDriver | SecretSourceProvider;
  readonly target: SecretBindingTarget;
  readonly refreshInterval?: RefreshInterval | undefined;
  readonly timeout?: Milliseconds | undefined;
}

/**
 * A store that holds nothing: `configureSecrets(appEnv, fromProcess, { apiKey: "-" })` in a profile takes `apiKey` out of
 * the bindings of the layers before it (the application's), so it is read from its process variable again — a `dev` that
 * works offline under an application that binds.
 */
export const fromProcess: SecretSourceProvider = Object.freeze({
  kind: "process",
  describes: "the process environment",
  resolve: () => Promise.reject(new Error("fromProcess holds no secret: it is asked for none")),
});

/** What `defineConfig({ secrets })` and `@Application({ secrets })` take: one `configureSecrets(…)` or a list. */
export type SecretsOption = SecretOverrides | readonly SecretOverrides[];

function layeredSecrets(
  layers: readonly (SecretsOption | undefined)[],
): Map<EnvContract, Map<string, SecretKeyBinding>> {
  const byKey = new Map<EnvContract, Map<string, SecretKeyBinding>>();
  for (const layer of layers)
    for (const { contract, source, bindings, refreshInterval, timeout } of (
      [] as SecretOverrides[]
    ).concat(layer ?? [])) {
      const keys = byKey.get(contract) ?? new Map<string, SecretKeyBinding>();
      for (const [key, target] of Object.entries(bindings))
        keys.set(key, { contract, key, source, target, refreshInterval, timeout });
      byKey.set(contract, keys);
    }
  return byKey;
}

/**
 * The keys of `layers`, the first the weakest (`@Application({ secrets })`, then each profile in order): a later layer
 * wins for a key of the same `defineEnv`, so a profile moves a secret to another store or id.
 */
export function mergedSecrets(layers: readonly (SecretsOption | undefined)[]): SecretKeyBinding[] {
  return [...layeredSecrets(layers).values()].flatMap((keys) =>
    [...keys.values()].filter((keyed) => keyed.source !== fromProcess),
  );
}

/** The secret references a later layer explicitly unbound with `fromProcess` (#1619). */
export function unboundSecretRefs(
  layers: readonly (SecretsOption | undefined)[],
): ReadonlySet<unknown> {
  const unbound = new Set<unknown>();
  for (const [contract, keys] of layeredSecrets(layers))
    for (const [key, keyed] of keys)
      if (keyed.source === fromProcess) unbound.add(Reflect.get(contract, key));
  return unbound;
}
