import { violation, type RuleViolation } from "../graph/rule-error.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { variableOfSecretRef } from "../environments/secret.js";
import type { SecretRef } from "../environments/env-ref.js";
import type { AssembledApplication } from "./assemble.js";
import { isImmutablePin, variableOfBinding } from "./secret-coordinates.js";
import { referencesOf } from "./referenced-variables.js";

/**
 * `[storage.rotating-encryption-secret]` (#1619): the keys a storage seals what it keeps under — `piiSecret`,
 * `idempotencySecret`, their previous ones, `anonymisationSecret` — and the keys of a PII policy make tokens and
 * fingerprints that outlive a run; a key a cloud store rotates live under them would leave what was made with the old
 * one unreadable. Only an immutable version pins such a key (`isImmutablePin`); the framework reads these keys by variable
 * name, so a bound variable is checked wherever it is named.
 */

const ROLLOUT: Readonly<Record<string, string>> = {
  piiSecret: "move to previousPiiSecret on a rollout",
  idempotencySecret: "move to previousIdempotencySecret on a rollout",
};

const KEY_OPTIONS: ReadonlySet<string> = new Set([
  "piiSecret",
  "previousPiiSecret",
  "idempotencySecret",
  "previousIdempotencySecret",
  "anonymisationSecret",
]);

/** A key stored data is sealed under: the option that names it, its variable, and what a message calls it. */
export interface SealingKey {
  readonly option: string;
  /** A key of the storage's own; else one of a PII policy. */
  readonly isStorageKey: boolean;
  readonly variable: string;
  readonly what: string;
}

/** Every key stored data is sealed under, where an option names it. */
export function sealingKeysOf(assembled: AssembledApplication): SealingKey[] {
  const policies = new Set(
    [...assembled.piiPolicies, ...assembled.workflows.flatMap((one) => one.pii?.classes ?? [])].map(
      (cls) => cls.name,
    ),
  );
  return referencesOf(assembled).flatMap(({ owner, path, reference }) => {
    const option = path.split(".").at(-1) ?? path;
    const isStorageKey = KEY_OPTIONS.has(option) && path === `${owner}.${option}`;
    const isPolicyKey = policies.has(owner) && (option === "secret" || option === "previousSecret");
    if (!isStorageKey && !isPolicyKey) return [];
    const what = isStorageKey ? `the storage's ${option}` : `the PII policy ${owner}'s ${option}`;
    return [{ option, isStorageKey, variable: variableOfSecretRef(reference as SecretRef), what }];
  });
}

/** The variables of the keys stored data is sealed under: a store that holds one is asked once, whatever its interval. */
export const sealingVariablesOf = (assembled: AssembledApplication): ReadonlySet<string> =>
  new Set(sealingKeysOf(assembled).map((one) => one.variable));

export function rotatingEncryptionSecretViolations(
  assembled: AssembledApplication,
): RuleViolation[] {
  const rotating = new Map<string, SecretKeyBinding>();
  for (const keyed of assembled.secretBindings)
    if (!isImmutablePin(keyed)) rotating.set(variableOfBinding(keyed), keyed);
  if (rotating.size === 0) return [];
  return sealingKeysOf(assembled).flatMap(({ option, variable, what }) => {
    const keyed = rotating.get(variable);
    if (keyed === undefined) return [];
    return [
      violation(
        "storage.rotating-encryption-secret",
        `${what} is held by ${keyed.source.describes} and can change under a running application: pin it with an immutable version (an exact versionId on AWS, a numeric version on Google and Vault KV v2, an explicit version of a store of your own — never a stage, latest or Ttl.Forever alone: a pod started after a rotation reads the new value), and ${ROLLOUT[option] ?? "roll a new key out by a rollout"}`,
        [assembled.name],
      ),
    ];
  });
}
