import { violation, type RuleViolation } from "../graph/rule-error.js";
import { variableOfSecretRef } from "../environments/secret.js";
import { invalidValueError } from "../environments/environment-rules.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { throwIfAny } from "./application-errors.js";
import type { AssembledApplication } from "./assemble.js";
import { referencesOf, type Reference } from "./referenced-variables.js";
import type { SecretRef } from "../environments/env-ref.js";
import { coordinateOf, placeOf, placeTextOf } from "./secret-coordinates.js";
import { VariableReference } from "../environments/variables.js";

/**
 * `[storage.secret-shared]` across the application (#1324b, #825): the variable of a database storage's
 * `piiSecret`, `previousPiiSecret`, `idempotencySecret`, `previousIdempotencySecret` or `anonymisationSecret` is read by nothing
 * else — no model provider's `apiKey`, no mesh `signingKey`, no PII policy's `secret`, no other component's
 * `env(…)` / `secret(…)`. Rotating a provider's key must never change every stored token or fingerprint.
 * (Two model providers may share one key: neither is a storage secret.) The storage's own four are
 * compared with each other by the storage's rules.
 */
export function sharedStorageSecretViolations(assembled: AssembledApplication): RuleViolation[] {
  return [...sharedVariableViolations(assembled), ...sharedPlaceViolations(assembled)];
}

/** The storage's own keys, by option, and the variable each reads. */
function storageKeysOf(assembled: AssembledApplication): (readonly [string, string])[] {
  const meta = assembled.storage?.database?.meta;
  if (meta === undefined) return [];
  const keys = [
    ["piiSecret", meta.piiSecret],
    ["previousPiiSecret", meta.previousPiiSecret],
    ["idempotencySecret", meta.idempotencySecret],
    ["previousIdempotencySecret", meta.previousIdempotencySecret],
    ["anonymisationSecret", meta.anonymisationSecret],
  ] as const;
  return keys.flatMap(([option, ref]) =>
    ref === undefined ? [] : [[option, variableOfSecretRef(ref as SecretRef)] as const],
  );
}

function sharedVariableViolations(assembled: AssembledApplication): RuleViolation[] {
  const own = assembled.storage?.database?.cls.name;
  const others = referencesOf(assembled).filter((found) => found.owner !== own);
  return storageKeysOf(assembled).flatMap(([option, variable]) =>
    others
      .filter((found) => variableOf(found.reference) === variable)
      .slice(0, 1)
      .map((found) =>
        violation(
          "storage.secret-shared",
          `the storage's ${option} reads ${variable}, as ${found.path} does — give the key a variable of its own: rotating it would change every stored value made with it, and the other reader's with it`,
          [assembled.name],
        ),
      ),
  );
}

const variableOf = (reference: Reference): string =>
  reference instanceof VariableReference
    ? reference.variable
    : variableOfSecretRef(reference as SecretRef);

/**
 * The same, for what a store holds (#1619): a storage key and any other component's key bound to one place of one store — the
 * same store, secret id and JSON key, whatever the version — are one secret under two variable names, which
 * `[storage.secret-shared]` refuses as it refuses one variable: a model vendor would receive the key a checkpoint is sealed
 * under. A version is no difference: the pinned key of a storage is the floating key of a provider at one moment. Among the
 * storage's own keys it is one: a rollout holds `piiSecret` and `previousPiiSecret` in two versions of one secret.
 */
function sharedPlaceViolations(
  assembled: AssembledApplication,
  values?: NodeJS.ProcessEnv,
): RuleViolation[] {
  const keys = storageKeysOf(assembled);
  if (assembled.secretBindings.length === 0) return [];
  const own = new Set(keys.map(([, variable]) => variable));
  const bound = assembled.secretBindings.map((keyed) => ({
    keyed,
    variable: variableOfSecretRef(Reflect.get(keyed.contract, keyed.key) as SecretRef),
    place: placeOf(keyed, values),
    coordinate: coordinateOf(keyed, values),
  }));
  return keys.flatMap(([option, variable]) => {
    const held = bound.filter((one) => one.variable === variable);
    const other = bound.find(
      (one) =>
        one.variable !== variable &&
        held.some((key) =>
          own.has(one.variable) ? key.coordinate === one.coordinate : key.place === one.place,
        ),
    );
    if (other === undefined) return [];
    return [
      violation(
        "storage.secret-shared",
        `the storage's ${option} is held where ${other.keyed.key} is: ${placeTextOf(other.keyed)} — give the key a secret of its own: rotating it would change every stored value made with it, and the other reader's with it`,
        [assembled.name],
      ),
    ];
  });
}

/** The same as the application starts, with each `env(…)` of a store or a secret id read: two variables may name one secret. */
export function assertStorageKeysApart(
  assembled: AssembledApplication,
  values: NodeJS.ProcessEnv,
): void {
  throwIfAny(sharedPlaceViolations(assembled, values), []);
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
      (found) => !refs.has(found.reference) && variableOf(found.reference) === variable,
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
