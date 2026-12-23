import type { SecretKeyBinding } from "../environments/overrides.js";
import { isVariableReference } from "../environments/define-env.js";
import { Ttl } from "../units/index.js";
import type { AssembledApplication } from "../application/assemble.js";

/**
 * `agboss describe`'s secrets (#1619 AC5): each key a cloud store holds — the store (its login), the secret's id, the JSON key,
 * the version, and whether it is pinned. The id as written (an `env(…)` is shown as `$VARIABLE`); never a value, a token or an answer.
 */

/** What a binding points at: `secret/id#jsonKey (version 3)`. */
function placeOf({ target }: SecretKeyBinding): string {
  const selector = typeof target === "object" && "secretId" in target ? target : undefined;
  const id = selector === undefined ? target : selector.secretId;
  const text =
    typeof id === "string" ? id : isVariableReference(id) ? "$" + id.variable : "$(setting)";
  const key = selector?.jsonKey === undefined ? "" : "#" + selector.jsonKey;
  const version = selector?.version === undefined ? "" : " (version " + selector.version + ")";
  const exact = selector?.versionId === undefined ? "" : " (versionId " + selector.versionId + ")";
  return text + key + version + exact;
}

/** Whether the store is asked once and never again. */
function isPinned(keyed: SecretKeyBinding): boolean {
  const interval =
    keyed.refreshInterval ?? ("create" in keyed.source ? keyed.source.refreshInterval : undefined);
  return interval === Ttl.Forever;
}

/** The lines of the secrets section; none without a bound secret. */
export function secretLines(assembled: AssembledApplication): string[] {
  const lines = assembled.secretBindings.map(
    (keyed) =>
      "  " +
      keyed.key +
      " → " +
      keyed.source.describes +
      " " +
      placeOf(keyed) +
      (isPinned(keyed) ? " · pinned" : ""),
  );
  return lines.length === 0 ? [] : ["secrets", ...lines];
}
