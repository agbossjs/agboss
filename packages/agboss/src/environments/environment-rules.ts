/**
 * The rules a `defineEnv` value (or a secret a component names) can break (#1324b): the error is
 * always `ConfigError.Environment` (`config.environment`), and its message names the rule in square
 * brackets, as the assembly rules do — `[environment.missing-variable] DATABASE_URL is not set
 * (databaseUrl)`. A message names variables, never values.
 */
import { ConfigError } from "../core/error-families/config-errors.js";

/** A rule of the environment: a variable that is not set, or one whose value does not fit. */
export type EnvironmentRule =
  "environment.missing-variable" | "environment.invalid-value" | "environment.secret-fetch-failed";

/** `[environment.missing-variable] text`. */
export const missingVariable = (text: string): string => `[environment.missing-variable] ${text}`;

/** `[environment.invalid-value] text`. */
export const invalidValue = (text: string): string => `[environment.invalid-value] ${text}`;

/** The error of an unset variable: its rule is a fact (`envCode`), not only the message's prefix. */
export const missingVariableError = (text: string): ConfigError.Environment =>
  new ConfigError.Environment({
    envCode: "environment.missing-variable",
    message: missingVariable(text),
  });

/** The error of a value that does not fit: its rule is a fact (`envCode`) too. */
export const invalidValueError = (text: string): ConfigError.Environment =>
  new ConfigError.Environment({
    envCode: "environment.invalid-value",
    message: invalidValue(text),
  });

/** The error of a secret a store could not give (#1619): the key, the store and the secret's id — never what the store answered. */
export const secretFetchFailedError = (text: string): ConfigError.Environment =>
  new ConfigError.Environment({
    envCode: "environment.secret-fetch-failed",
    message: `[environment.secret-fetch-failed] ${text}`,
  });
