import { violation, type RuleViolation } from "../graph/rule-error.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { variableOfSecretRef } from "../environments/secret.js";
import type { SecretRef } from "../environments/env-ref.js";
import type { AssembledApplication } from "./assemble.js";
import { selectorOf } from "./secret-coordinates.js";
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

/**
 * Whether the binding names content that never changes: an exact `versionId`, or a version the store says is immutable (a
 * numeric Google or Vault KV v2 version). A stage (`AWSCURRENT`), `latest`, an alias and `Ttl.Forever` alone are no pin: they
 * stop the polling of one instance, and every pod that starts after a rotation still reads the new value.
 */
export function isImmutablePin(keyed: SecretKeyBinding): boolean {
  const selector = selectorOf(keyed.target);
  if (selector?.versionId !== undefined) return true;
  if (selector?.version === undefined) return false;
  return keyed.source.isImmutableVersion?.(selector.version) === true;
}

export function rotatingEncryptionSecretViolations(
  assembled: AssembledApplication,
): RuleViolation[] {
  const rotating = new Map<string, SecretKeyBinding>();
  for (const keyed of assembled.secretBindings)
    if (!isImmutablePin(keyed))
      rotating.set(variableOfSecretRef(Reflect.get(keyed.contract, keyed.key) as SecretRef), keyed);
  if (rotating.size === 0) return [];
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
    const keyed = rotating.get(variableOfSecretRef(reference as SecretRef));
    if (keyed === undefined) return [];
    const what = isStorageKey ? `the storage's ${option}` : `the PII policy ${owner}'s ${option}`;
    return [
      violation(
        "storage.rotating-encryption-secret",
        `${what} is held by ${keyed.source.describes} and can change under a running application: pin it with an immutable version (an exact versionId on AWS, a numeric version on Google and Vault KV v2 — never a stage, latest or Ttl.Forever alone: a pod started after a rotation reads the new value), and ${ROLLOUT[option] ?? "roll a new key out by a rollout"}`,
        [assembled.name],
      ),
    ];
  });
}
