import type { SecretKeyBinding } from "../environments/overrides.js";
import { Ttl } from "../units/index.js";
import { isImmutablePin, placeTextOf, selectorOf } from "../application/secret-coordinates.js";
import type { AssembledApplication } from "../application/assemble.js";

/**
 * `agboss describe`'s secrets (#1619 AC5): each key a cloud store holds — the store (its login), the secret's id, the JSON key,
 * the version, and whether it is pinned to one that never changes or only asked once. The id as written (an `env(…)` is shown as `$VARIABLE`); never a value, a token or an answer.
 */

/** What a binding points at: `secret/id#jsonKey (version 3)`. */
function placeOf(keyed: SecretKeyBinding): string {
  const { version, versionId } = selectorOf(keyed.target) ?? {};
  const named = version === undefined ? "" : ` (version ${version})`;
  const exact = versionId === undefined ? "" : ` (versionId ${versionId})`;
  return placeTextOf(keyed) + named + exact;
}

/** `pinned`: the version's content never changes. `asked once`: nothing is polled, but a pod started later may read another value. */
function renewalOf(keyed: SecretKeyBinding): string {
  if (isImmutablePin(keyed)) return " · pinned";
  const interval =
    keyed.refreshInterval ?? ("create" in keyed.source ? keyed.source.refreshInterval : undefined);
  return interval === Ttl.Forever ? " · asked once" : "";
}

/** The lines of the secrets section; none without a bound secret. */
export function secretLines(assembled: AssembledApplication): string[] {
  const lines = assembled.secretBindings.map(
    (keyed) =>
      "  " + keyed.key + " → " + keyed.source.describes + " " + placeOf(keyed) + renewalOf(keyed),
  );
  return lines.length === 0 ? [] : ["secrets", ...lines];
}
