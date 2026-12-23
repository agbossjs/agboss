import { isVariableReference } from "../environments/define-env.js";
import type { SecretFieldSelector, SecretKeyBinding } from "../environments/overrides.js";

/**
 * Where a bound secret is (#1619): the store, the secret's id, the JSON key and the version, as written — never a value. Two
 * bindings with one coordinate are one secret under two names, however their variables are named and however many objects
 * describe the store, so the coordinate is made of what the descriptor says (its kind, its settings by name, an `env(…)` as
 * `$VARIABLE`), never of its identity.
 */

/** The selector of a binding, when it is one and not a bare id. */
export const selectorOf = (target: SecretKeyBinding["target"]): SecretFieldSelector | undefined =>
  typeof target === "object" && "secretId" in target ? target : undefined;

/** A setting as text: a literal as it is, an `env(…)` by the variable it names. */
const textOf = (setting: unknown): string =>
  typeof setting === "string"
    ? setting
    : isVariableReference(setting)
      ? "$" + setting.variable
      : "$(setting)";

/** The id a binding names, as text. */
export function secretIdTextOf(target: SecretKeyBinding["target"]): string {
  const selector = selectorOf(target);
  return textOf(selector === undefined ? target : selector.secretId);
}

/** The store a binding is in: a driver by its kind and settings, any other store by its kind and what it says of itself. */
function storeTextOf(source: SecretKeyBinding["source"]): string {
  if (!("create" in source)) return [source.kind, source.describes].join("|");
  const settings = Object.entries(source.parameters)
    .sort(([one], [other]) => one.localeCompare(other))
    .map(([name, value]) => name + "=" + textOf(value));
  return [source.kind, source.describes, ...settings].join("|");
}

/** The place a binding stands for. */
export function coordinateOf(keyed: SecretKeyBinding): string {
  const selector = selectorOf(keyed.target);
  return [
    storeTextOf(keyed.source),
    secretIdTextOf(keyed.target),
    selector?.jsonKey ?? "",
    selector?.version ?? "",
    selector?.versionId ?? "",
  ].join("\0");
}

/** The place for a message: `id#jsonKey`, no store settings. */
export function placeTextOf(keyed: SecretKeyBinding): string {
  const selector = selectorOf(keyed.target);
  return (
    secretIdTextOf(keyed.target) + (selector?.jsonKey === undefined ? "" : "#" + selector.jsonKey)
  );
}
