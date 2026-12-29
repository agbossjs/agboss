import { inspect } from "node:util";
import type { SecretDriver } from "../cloud/secret-driver.js";
import type { OptionalSecretRef, SecretRef } from "./env-ref.js";
import { invalidValueError, missingVariableError } from "./environment-rules.js";
import type { SecretBindingTarget, SecretsOptions } from "./overrides.js";
import type { SecretSourceProvider } from "./secret-runtime.js";

/** What a `Secret` prints as, everywhere: logs, traces, JSON, `agboss describe`, error messages. */
export const SECRET_MASK = "***";

/** The framework's access to a secret: its variable, and a resolved copy (never public). */
interface SecretAccess {
  readonly variableOf: (secret: Secret) => string;
  readonly isResolved: (secret: Secret) => boolean;
  readonly create: (variable: string, value: string | undefined) => Secret;
  readonly live: (variable: string, read: () => string) => Secret;
}

let access: SecretAccess | undefined;

/**
 * A secret value of the environment (#261): set only from a process variable with `secret("X")` — a
 * literal does not compile (the class has a private field), and a `Secret` is not a `string`. It
 * prints as `***`; only `.reveal()` gives the value.
 */
export class Secret {
  readonly #variable: string;
  readonly #value: string | (() => string) | undefined;

  static {
    access = {
      variableOf: (secret) => secret.#variable,
      isResolved: (secret) => secret.#value !== undefined,
      create: (variable, value) => new Secret(variable, value),
      live: (variable, read) => new Secret(variable, read),
    };
  }

  private constructor(variable: string, value: string | (() => string) | undefined) {
    this.#variable = variable;
    this.#value = value;
  }

  /** The value itself — the only way to it; read it where it is used, never to store or print it. */
  reveal(): string {
    if (this.#value === undefined) {
      throw missingVariableError(
        `the secret from ${this.#variable} is not resolved: read it from the application's defineEnv values (deps: [appEnv]), not from the reference`,
      );
    }
    return typeof this.#value === "function" ? this.#value() : this.#value;
  }

  toString(): string {
    return SECRET_MASK;
  }

  toJSON(): string {
    return SECRET_MASK;
  }

  [inspect.custom](): string {
    return SECRET_MASK;
  }
}

function secretAccess(): SecretAccess {
  if (access === undefined)
    // Stryker disable next-line CallExpression: equivalent: unreachable guard — Secret's static block initializes access unconditionally at module load
    throw new Error(
      // Stryker disable next-line StringLiteral: equivalent: unreachable guard — Secret's static block initializes access unconditionally at module load
      "unreachable: Secret's static block did not run",
    );
  return access;
}

/** The process variable a secret is read from. */
export const variableOfSecret = (value: Secret): string => secretAccess().variableOf(value);

/** Whether a secret holds its value (resolved at start), or only names its variable. */
export const isResolvedSecret = (value: Secret): boolean => secretAccess().isResolved(value);

/** The secret of `variable` with its value, as the application's environment holds it. */
export const resolvedSecret = (variable: string, value: string): Secret =>
  secretAccess().create(variable, value);

/**
 * A secret whose value a cloud store rotates (#1619): `read` gives the value of the moment, so every `reveal()`
 * sees a rotation without the holder being rebuilt. `variable` names it in messages (a logical key).
 */
export const liveSecret = (variable: string, read: () => string): Secret =>
  secretAccess().live(variable, read);

/** A secret that may be unset (`secret.optional("X")`, #1324): `Secret | undefined` once resolved. */
export class OptionalSecretReference {
  constructor(readonly variable: string) {}
}

/** `secret("X")`, `secret.optional("X")` and `secret.from(source, target)`: what `defineEnv` and component options take. */
export interface SecretReader {
  (variable: string): Secret & SecretRef;
  optional(variable: string): OptionalSecretRef;
  /**
   * Single-profile shorthand (#1619): binds a secret directly to a cloud store driver or custom
   * `SecretSourceProvider` instead of a process variable. Prefetched fail-closed at startup and
   * rotated live while the application runs; `reveal()` stays synchronous.
   */
  from(
    source: SecretDriver | SecretSourceProvider,
    target: SecretBindingTarget,
    options?: SecretsOptions,
  ): Secret & SecretRef;
}

/** Where a `secret.from(source, target, options?)` reference reads its value from (#1619). */
export interface DirectSecretBinding {
  readonly source: SecretDriver | SecretSourceProvider;
  readonly target: SecretBindingTarget;
  readonly refreshInterval?: SecretsOptions["refreshInterval"] | undefined;
  readonly timeout?: SecretsOptions["timeout"] | undefined;
}

const directBindings = new WeakMap<Secret, DirectSecretBinding>();
let nextDirectId = 0;

function directTargetLabel(target: SecretBindingTarget): string {
  if (typeof target === "string") return target;
  if ("secretId" in target) {
    const id =
      typeof target.secretId === "string" ? target.secretId : `$${target.secretId.variable}`;
    return target.jsonKey === undefined ? id : `${id}#${target.jsonKey}`;
  }
  return `$${target.variable}`;
}

function assertDirectBinding(source: unknown, target: unknown): void {
  if (typeof source !== "object" || source === null)
    throw invalidValueError("secret.from: source must be a SecretDriver or SecretSourceProvider");
  if ("kind" in source && (source as { readonly kind: unknown }).kind === "process")
    throw invalidValueError(
      'secret.from: fromProcess holds no secret — use secret("VARIABLE") for a process variable',
    );
  const isTarget =
    typeof target === "string" ? target !== "" : typeof target === "object" && target !== null;
  if (!isTarget)
    throw invalidValueError("secret.from: target must be a secret id, EnvRef, or selector");
}

/**
 * `databaseUrl: secret("DATABASE_URL")` — a `Secret` from a process variable, read when the app
 * starts; no default (a secret is never written in code).
 */
export const secret: SecretReader = Object.assign(
  (variable: string): Secret & SecretRef =>
    secretAccess().create(variable, undefined) as Secret & SecretRef,
  {
    optional: (variable: string): OptionalSecretRef =>
      new OptionalSecretReference(variable) as OptionalSecretRef,
    from: (
      source: SecretDriver | SecretSourceProvider,
      target: SecretBindingTarget,
      options: SecretsOptions = {},
    ): Secret & SecretRef => {
      assertDirectBinding(source, target);
      nextDirectId += 1;
      const variable = `secret.from(${source.kind}:${directTargetLabel(target)})#${String(nextDirectId)}`;
      const instance = secretAccess().create(variable, undefined) as Secret & SecretRef;
      directBindings.set(
        instance,
        Object.freeze({
          source,
          target,
          refreshInterval: options.refreshInterval,
          timeout: options.timeout,
        }),
      );
      return instance;
    },
  },
);

/** The direct cloud binding of a `secret.from(…)` reference, if it is one (#1619). */
export const directSecretOf = (value: unknown): DirectSecretBinding | undefined =>
  value instanceof Secret ? directBindings.get(value) : undefined;

/** The process variable of a `secret(…)` or `secret.optional(…)` reference. */
export const variableOfSecretRef = (ref: SecretRef | OptionalSecretRef): string =>
  ref instanceof Secret ? variableOfSecret(ref) : ref.variable;
