import { violation, type RuleViolation } from "../graph/rule-error.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { variableOfSecretRef } from "../environments/secret.js";
import type { SecretRef } from "../environments/env-ref.js";
import { Ttl } from "../units/index.js";
import type { AssembledApplication } from "./assemble.js";
import { referencesOf } from "./referenced-variables.js";

/**
 * `[storage.rotating-encryption-secret]` (#1619): the keys a storage seals what it keeps under — `piiSecret`,
 * `idempotencySecret`, their previous ones, `anonymisationSecret` — and the keys of a PII policy make tokens and
 * fingerprints that outlive a run; a key a cloud store rotates live under them would leave what was made with the old
 * one unreadable. A secret of a store is pinned by `refreshInterval: Ttl.Forever` (the store's, or `configureSecrets`')
 * or by a `version`; the framework reads these keys by variable name, so a bound variable is checked wherever it is named.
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

/** Whether the binding stops asking its store, or asks only for a version that does not change. */
function isPinned(keyed: SecretKeyBinding): boolean {
  const { source, target } = keyed;
  const interval =
    keyed.refreshInterval ?? ("create" in source ? source.refreshInterval : undefined);
  const hasVersion =
    typeof target === "object" && "secretId" in target && target.version !== undefined;
  return interval === Ttl.Forever || hasVersion;
}

export function rotatingEncryptionSecretViolations(
  assembled: AssembledApplication,
): RuleViolation[] {
  const rotating = new Map<string, SecretKeyBinding>();
  for (const keyed of assembled.secretBindings)
    if (!isPinned(keyed))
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
        `${what} is held by ${keyed.source.describes} and rotates while the application runs: pin it with refreshInterval: Ttl.Forever or a version, and ${ROLLOUT[option] ?? "roll a new key out by a rollout"}`,
        [assembled.name],
      ),
    ];
  });
}
