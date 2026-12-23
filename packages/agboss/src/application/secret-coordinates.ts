import { isVariableReference, resolveReferences } from "../environments/define-env.js";
import type { SecretRef } from "../environments/env-ref.js";
import { variableOfSecretRef } from "../environments/secret.js";
import type { SecretFieldSelector, SecretKeyBinding } from "../environments/overrides.js";

/**
 * Where a bound secret is (#1619): the store, the secret's id, the JSON key and the version, as written — never a value. Two
 * bindings with one coordinate are one secret under two names, however their variables are named and however many objects
 * describe the store, so the coordinate is made of what the descriptor says (its kind, its settings by name, an `env(…)` as
 * `$VARIABLE`), never of its identity.
 */

/** What an `env(…)` of a setting is read from: none while nothing is read (`agboss check`). */
type Values = NodeJS.ProcessEnv | undefined;

/** The selector of a binding, when it is one and not a bare id. */
export const selectorOf = (target: SecretKeyBinding["target"]): SecretFieldSelector | undefined =>
  typeof target === "object" && "secretId" in target ? target : undefined;

/** The variable of the key a binding stands in for. */
export const variableOfBinding = (keyed: SecretKeyBinding): string =>
  variableOfSecretRef(Reflect.get(keyed.contract, keyed.key) as SecretRef);

/** A setting as text: a literal as it is, an `env(…)` by its value when it is read and set, else by the variable it names. */
function textOf(setting: unknown, values?: Values): string {
  if (typeof setting === "string") return setting;
  if (!isVariableReference(setting)) return "$(setting)";
  if (values === undefined) return "$" + setting.variable;
  try {
    return String(resolveReferences({ setting }, values, "a secrets store").setting);
  } catch {
    // unset: the store's own start says so, naming it
    return "$" + setting.variable;
  }
}

/** The id a binding names, as text. */
export function secretIdTextOf(target: SecretKeyBinding["target"], values?: Values): string {
  const selector = selectorOf(target);
  return textOf(selector === undefined ? target : selector.secretId, values);
}

/** A version that names no content of its own: none, or the newest. */
const MOVING_VERSION = /^\s*(latest)?\s*$/i;
/** What is no AWS `VersionId`: nothing, or a stage, which moves with each rotation. */
const NO_VERSION_ID = /^\s*(AWS(CURRENT|PENDING|PREVIOUS))?\s*$/i;

/**
 * Whether the binding names content that never changes (#1619): an exact `versionId` of a store that takes one, a version the
 * store says is immutable (a numeric Google or Vault KV v2 version), or an explicit version of a store of your own, which a
 * store that knows better refuses (`isImmutableVersion`). A stage (`AWSCURRENT`), `latest`, an alias and `Ttl.Forever` alone are
 * no pin: they stop the polling of one instance, and every pod that starts after a rotation still reads the new value.
 */
export function isImmutablePin({ source, target }: SecretKeyBinding): boolean {
  const { version, versionId } = selectorOf(target) ?? {};
  if ("create" in source) {
    if (versionId !== undefined && source.supportsVersionId === true)
      return !NO_VERSION_ID.test(versionId);
    return version !== undefined && source.isImmutableVersion?.(version) === true;
  }
  if (version === undefined || MOVING_VERSION.test(version)) return false;
  return source.isImmutableVersion === undefined || source.isImmutableVersion(version);
}

/**
 * The store a binding is in: a driver by its kind and where it is (`place`: who logs in to it is no part of that), all its
 * settings when it does not say; any other store by its kind and what it says of itself.
 */
function storeTextOf(source: SecretKeyBinding["source"], values: Values): string {
  if (!("create" in source)) return [source.kind, source.describes].join("|");
  const settings = Object.entries(source.place ?? source.parameters)
    .sort(([one], [other]) => one.localeCompare(other))
    .map(([name, value]) => name + "=" + textOf(value, values));
  return [source.kind, ...settings].join("|");
}

/** Where a secret is, whatever its version: the store, the id and the JSON key (the store's default one when none is named). */
export function placeOf(keyed: SecretKeyBinding, values?: Values): string {
  return [
    storeTextOf(keyed.source, values),
    secretIdTextOf(keyed.target, values),
    selectorOf(keyed.target)?.jsonKey ?? keyed.source.defaultJsonKey ?? "",
  ].join("\0");
}

/** The place and the version a binding stands for. */
export function coordinateOf(keyed: SecretKeyBinding, values?: Values): string {
  const selector = selectorOf(keyed.target);
  return [placeOf(keyed, values), selector?.version ?? "", selector?.versionId ?? ""].join("\0");
}

/** The place for a message: `id#jsonKey`, no store settings. */
export function placeTextOf(keyed: SecretKeyBinding): string {
  const selector = selectorOf(keyed.target);
  return (
    secretIdTextOf(keyed.target) + (selector?.jsonKey === undefined ? "" : "#" + selector.jsonKey)
  );
}
