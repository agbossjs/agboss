import { violation } from "../graph/rule-error.js";
import { invalidValueError } from "../environments/environment-rules.js";
import type { Secret } from "../environments/secret.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { throwIfAny } from "./application-errors.js";
import type { AssembledApplication } from "./assemble.js";
import { variableOfBinding } from "./secret-coordinates.js";
import { sealingKeysOf, type SealingKey } from "./storage-rotating-secrets.js";

/**
 * `[storage.secret-shared]` by the values themselves (#1619): once the stores have answered and before anything is built, a key
 * stored data is sealed under is compared with every other secret the stores gave. The place tells most spellings of one secret
 * (`isOneSecret`); the value tells the rest — a copy under another id, a replica, a private endpoint, a store of one's own. A
 * refusal names the bindings, never a value or its length.
 */

/** A bound secret and what its store gave for it. */
interface Given {
  readonly keyed: SecretKeyBinding;
  readonly variable: string;
  readonly value: string;
}

/** The texts inside a JSON text, however they were escaped; none for a text that is no JSON object or list. */
function textsIn(value: string): string[] {
  const texts: string[] = [];
  const collected = (_key: string, inner: unknown): unknown => {
    if (typeof inner === "string" || typeof inner === "number") texts.push(String(inner));
    return inner;
  };
  try {
    const parsed: unknown = JSON.parse(value, collected);
    return typeof parsed === "object" && parsed !== null ? texts : [];
  } catch {
    // no JSON: the text as it is was compared
    return [];
  }
}

/** Whether `other` gives away `key`: it is the key, it holds it, or it is a field of the JSON the key is the whole of. */
const givesAway = (other: string, key: string): boolean =>
  other.includes(key) ||
  textsIn(other).some((text) => text.includes(key)) ||
  textsIn(key).includes(other);

/** A key a store holds with white space around it is another key than the one the process held without it. */
function assertNoOuterSpace(key: SealingKey, held: Given | undefined): void {
  if (held === undefined || held.value === held.value.trim()) return;
  throw invalidValueError(
    `${held.keyed.key}: ${key.what} starts or ends with white space in ${held.keyed.source.describes}: a key of the same letters without it is another key, so store it without`,
  );
}

/** Refuses the start when a secret of the stores is, or holds, a key stored data is sealed under. */
export function assertSealingValuesApart(
  assembled: AssembledApplication,
  secrets: ReadonlyMap<unknown, Secret>,
  processEnv: NodeJS.ProcessEnv,
): void {
  const given = assembled.secretBindings.flatMap((keyed): Given[] => {
    const secret = secrets.get(Reflect.get(keyed.contract, keyed.key));
    return secret === undefined
      ? []
      : [{ keyed, variable: variableOfBinding(keyed), value: secret.reveal() }];
  });
  const keys = sealingKeysOf(assembled);
  const violations = keys.flatMap((key) => {
    const held = given.find((one) => one.variable === key.variable);
    assertNoOuterSpace(key, held);
    // what a server is sent of a value is without its outer white space
    const value = (held?.value ?? processEnv[key.variable] ?? "").trim();
    if (value === "") return [];
    // the storage's own keys may be one another's (a rollout's two versions), and so may the policies'
    const kin = new Set(
      keys.filter((one) => one.isStorageKey === key.isStorageKey).map((one) => one.variable),
    );
    const other = given.find((one) => !kin.has(one.variable) && givesAway(one.value, value));
    if (other === undefined) return [];
    return [
      violation(
        "storage.secret-shared",
        `${key.what} is the value the store gave for ${other.keyed.key}, or a part of it: give the key a secret of its own — whoever is sent ${other.keyed.key} could open what is sealed under it`,
        [assembled.name],
      ),
    ];
  });
  throwIfAny(violations, []);
}
