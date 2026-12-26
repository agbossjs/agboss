import type { SecretKeyBinding } from "../environments/overrides.js";
import { Ttl } from "../units/index.js";
import {
  isImmutablePin,
  placeTextOf,
  secretIdTextOf,
  selectorOf,
} from "../application/secret-coordinates.js";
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

/** A bound cloud secret as data (#1619 AC5): store description, coordinate and renewal mode; never a value. */
export interface DescribedSecret {
  readonly key: string;
  readonly store: string;
  readonly secretId: string;
  readonly jsonKey?: string;
  readonly version?: string;
  readonly versionId?: string;
  readonly renewal: "rotating" | "asked-once" | "pinned";
}

function renewalModeOf(keyed: SecretKeyBinding): DescribedSecret["renewal"] {
  if (isImmutablePin(keyed)) return "pinned";
  const interval =
    keyed.refreshInterval ?? ("create" in keyed.source ? keyed.source.refreshInterval : undefined);
  return interval === Ttl.Forever ? "asked-once" : "rotating";
}

/** `pinned`: the version's content never changes. `asked once`: nothing is polled, but a pod started later may read another value. */
function renewalOf(keyed: SecretKeyBinding): string {
  const mode = renewalModeOf(keyed);
  if (mode === "pinned") return " · pinned";
  return mode === "asked-once" ? " · asked once" : "";
}

/** The bound cloud secrets as data; never a value, a token or an answer. */
export function describedSecretsOf(assembled: AssembledApplication): readonly DescribedSecret[] {
  return assembled.secretBindings.map((keyed) => {
    const selector = selectorOf(keyed.target);
    return {
      key: keyed.key,
      store: keyed.source.describes,
      secretId: secretIdTextOf(keyed.target),
      ...(selector?.jsonKey === undefined ? {} : { jsonKey: selector.jsonKey }),
      ...(selector?.version === undefined ? {} : { version: selector.version }),
      ...(selector?.versionId === undefined ? {} : { versionId: selector.versionId }),
      renewal: renewalModeOf(keyed),
    };
  });
}

/** `{ secrets }` when any cloud secret is bound; empty otherwise. */
export function describedSecretsFieldOf(assembled: AssembledApplication): {
  readonly secrets?: readonly DescribedSecret[];
} {
  const secrets = describedSecretsOf(assembled);
  return secrets.length === 0 ? {} : { secrets };
}

/** The lines of the secrets section; none without a bound secret. */
export function secretLines(assembled: AssembledApplication): string[] {
  const lines = assembled.secretBindings.map(
    (keyed) =>
      "  " + keyed.key + " → " + keyed.source.describes + " " + placeOf(keyed) + renewalOf(keyed),
  );
  return lines.length === 0 ? [] : ["secrets", ...lines];
}
