import { isVariableReference, resolveReferences } from "../environments/define-env.js";
import type { EnvContract, SecretRef } from "../environments/env-ref.js";
import { invalidValueError } from "../environments/environment-rules.js";
import { directSecretOf, variableOfSecretRef } from "../environments/secret.js";
import type { SecretFieldSelector, SecretKeyBinding } from "../environments/overrides.js";
import { canonicalPlaceOf, type CanonicalPlace } from "../cloud/secret-places.js";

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
    // Stryker disable next-line StringLiteral: any error from resolveReferences is discarded in catch below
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

/** The settings that say where a driver's store is, as text: `place` (who logs in to it is no part of that), else all of them. */
const placeSettingsOf = (
  source: Extract<SecretKeyBinding["source"], { create: unknown }>,
  values: Values,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(source.place ?? source.parameters).map(([name, value]) => [
      name,
      textOf(value, values),
    ]),
  );

/** Where a binding's secret is, in one spelling: a driver's by its kind and settings, any other store's by what it says of itself. */
function canonicalOf({ source, target }: SecretKeyBinding, values: Values): CanonicalPlace {
  const id = secretIdTextOf(target, values);
  if ("create" in source) {
    const role = source.parameters["aws.roleArn"];
    const settings = placeSettingsOf(source, values);
    return canonicalPlaceOf(
      { kind: source.kind, settings, roleArn: role === undefined ? role : textOf(role, values) },
      id,
    );
  }
  return { store: [source.kind, source.describes].join("|"), id };
}

/** The place and the version a binding stands for, as written: what tells two bindings of one variable apart. */
export function coordinateOf(keyed: SecretKeyBinding): string {
  const { source, target } = keyed;
  const settings =
    "create" in source
      ? Object.entries(placeSettingsOf(source, undefined))
          .sort(([one], [other]) => one.localeCompare(other))
          .map(([name, value]) => name + "=" + value)
      : [source.describes];
  const selector = selectorOf(target);
  return [
    [source.kind, ...settings].join("|"),
    secretIdTextOf(target),
    selector?.jsonKey ?? source.defaultJsonKey ?? "",
    selector?.version ?? "",
    selector?.versionId ?? "",
  ].join("\0");
}

/**
 * Whether two bindings read one secret, in any version and however each is spelled (`canonicalPlaceOf`). One that names no JSON
 * key reads the whole of it, or a key only its content tells: it overlaps every field.
 */
export function isOneSecret(
  one: SecretKeyBinding,
  other: SecretKeyBinding,
  values?: Values,
): boolean {
  const [a, b] = [canonicalOf(one, values), canonicalOf(other, values)];
  const [key, otherKey] = [selectorOf(one.target)?.jsonKey, selectorOf(other.target)?.jsonKey];
  return (
    a.store === b.store &&
    a.id === b.id &&
    // two accounts are two secrets; a name asked under no named role does not say its account
    (a.account === undefined || b.account === undefined || a.account === b.account) &&
    (key === undefined || otherKey === undefined || key === otherKey)
  );
}

/** What tells two secrets the place takes for one apart: a name does not say its account, nor a store of one's own which it is. */
export function wayOutOf({ source }: SecretKeyBinding): string {
  if (source.kind === "aws-secrets-manager")
    return " (two secrets of one name in two accounts: name each by its full ARN)";
  return "create" in source
    ? ""
    : " (two stores that describe themselves alike: give each a `describes` of its own)";
}

/** Whether two bindings of one secret name one version of it. */
export function isOneVersion(one: SecretKeyBinding, other: SecretKeyBinding): boolean {
  const [a, b] = [selectorOf(one.target), selectorOf(other.target)];
  return a?.version === b?.version && a?.versionId === b?.versionId;
}

/** The place for a message: `id#jsonKey`, no store settings. */
export function placeTextOf(keyed: SecretKeyBinding): string {
  const selector = selectorOf(keyed.target);
  return (
    secretIdTextOf(keyed.target) + (selector?.jsonKey === undefined ? "" : "#" + selector.jsonKey)
  );
}

/** Whether the store itself says the binding's content never changes: nothing is left to ask it again for. */
export const isVouchedPin = (keyed: SecretKeyBinding): boolean =>
  isImmutablePin(keyed) &&
  ("create" in keyed.source || keyed.source.isImmutableVersion !== undefined);

/**
 * Merges `secret.from(…)` bindings discovered across an application's references into `explicit` (#1619).
 * An explicit `configureSecrets` binding on the same reference wins; unbinding a `secret.from(…)` reference
 * with `fromProcess` fails closed because it has no process variable to fall back to.
 */
export function withDirectSecrets(
  explicit: readonly SecretKeyBinding[],
  references: readonly { readonly path: string; readonly reference: unknown }[],
  unbound: ReadonlySet<unknown>,
): readonly SecretKeyBinding[] {
  const seen = new Set<unknown>(
    explicit.map((keyed): unknown => Reflect.get(keyed.contract, keyed.key)),
  );
  const added: SecretKeyBinding[] = [];
  for (const { path, reference } of references) {
    const direct = directSecretOf(reference);
    if (direct === undefined || seen.has(reference)) continue;
    if (unbound.has(reference))
      throw invalidValueError(
        `${path} is bound with secret.from(…) and has no process variable — cannot unbind it with fromProcess`,
      );
    seen.add(reference);
    const depsKey = /\.deps\.(?:\d+\.)?(.+)$/u.exec(path);
    const key = depsKey === null ? path : (depsKey[1] ?? path);
    added.push({
      contract: Object.freeze({ [key]: reference }) as EnvContract,
      key,
      source: direct.source,
      target: direct.target,
      refreshInterval: direct.refreshInterval,
      timeout: direct.timeout,
    });
  }
  return added.length === 0 ? explicit : [...explicit, ...added];
}
