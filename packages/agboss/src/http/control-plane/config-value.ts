import { ConfigError } from "../../core/error-families/config-errors.js";
import type { EnvRef, SecretRef } from "../../environments/env-ref.js";
import { Secret, isResolvedSecret, variableOfSecretRef } from "../../environments/secret.js";

/**
 * A setting an authenticator reads once, when it is made (#1626): a literal, an `EnvRef` or a
 * `secret("X")` read from the process's variables — never at a request, and never named in a message
 * by its value.
 */

const unset = (what: string, variable: string): ConfigError.Option =>
  new ConfigError.Option({
    message: `[control.setting-missing] ${what} has no value: the variable ${variable} is not set`,
  });

/** The text of a setting: the literal, or the variable's value; an unset or empty one fails the start. */
export function textOf(
  what: string,
  value: string | EnvRef<string>,
  env: NodeJS.ProcessEnv,
): string {
  if (typeof value === "string") {
    if (value === "")
      throw new ConfigError.Option({ message: `[control.setting-missing] ${what} is empty` });
    return value;
  }
  const text = env[value.variable];
  if (text === undefined || text === "") throw unset(what, value.variable);
  return text;
}

/** The value of a secret setting: a resolved `Secret` as it is, a reference from its variable; unset or empty fails the start. */
export function secretTextOf(what: string, ref: SecretRef, env: NodeJS.ProcessEnv): string {
  if (ref instanceof Secret && isResolvedSecret(ref)) return ref.reveal();
  const variable = variableOfSecretRef(ref);
  const text = env[variable];
  if (text === undefined || text === "") throw unset(what, variable);
  return text;
}
