import { violation } from "../graph/rule-error.js";
import { invalidValueError } from "../environments/environment-rules.js";
import type { SecretRef } from "../environments/env-ref.js";
import { variableOfSecretRef, type Secret } from "../environments/secret.js";
import { VariableReference } from "../environments/variables.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { throwIfAny } from "./application-errors.js";
import type { AssembledApplication } from "./assemble.js";
import { referencesOf } from "./referenced-variables.js";
import { variableOfBinding } from "./secret-coordinates.js";
import { sealingKeysOf, type SealingKey } from "./storage-rotating-secrets.js";

/**
 * `[storage.secret-shared]` by the values themselves (#1619): once the stores have answered and before anything is built, a key
 * stored data is sealed under is compared with every other secret the stores gave, and one a store gave with those of the
 * process. The place tells most spellings of one secret (`isOneSecret`); the value tells the rest — a copy under another id, a
 * replica, a host name of one's own, a store of one's own — for the versions this start read. A refusal names the bindings,
 * never a value or its length.
 */

/** A secret a sealing key is compared with. */
interface Compared {
  readonly variable: string;
  readonly value: string;
  /** What a message calls it. */
  readonly name: string;
}

/** A bound secret and what its store gave for it. */
interface Given extends Compared {
  readonly keyed: SecretKeyBinding;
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

/** What the option of the old key is, for each key that can be rotated. */
const PREVIOUS: Readonly<Record<string, string>> = {
  piiSecret: "previousPiiSecret",
  idempotencySecret: "previousIdempotencySecret",
  secret: "previousSecret",
};

/**
 * A key a store holds with white space around it is refused: what a file or a form added is easily another key than the one in
 * use. The message sends nobody to another key: one in use stays where it is read to the letter, and is rotated from there.
 */
function assertNoOuterSpace(key: SealingKey, held: Given | undefined): void {
  if (held === undefined || held.value === held.value.trim()) return;
  const previous = PREVIOUS[key.option];
  const rotated =
    previous === undefined
      ? ""
      : `, or is rotated from there: the old key as ${previous} from its variable, a new one as ${key.option} in the store`;
  throw invalidValueError(
    `${held.keyed.key}: ${key.what} starts or ends with white space in ${held.keyed.source.describes}, and without it it would be another key, which opens nothing sealed under this one. A key already in use stays in its process variable, to the letter${rotated}. Only a key nothing is sealed under yet is stored anew with no white space around it`,
  );
}

/** What the process holds for the application's other secrets: those no store holds. */
function processSecretsOf(
  assembled: AssembledApplication,
  processEnv: NodeJS.ProcessEnv,
  bound: ReadonlySet<string>,
): Compared[] {
  return referencesOf(assembled).flatMap(({ path, reference }) => {
    if (reference instanceof VariableReference) return [];
    const variable = variableOfSecretRef(reference as SecretRef);
    const value = processEnv[variable] ?? "";
    return value === "" || bound.has(variable) ? [] : [{ variable, value, name: path }];
  });
}

const sharedValue = (key: SealingKey, name: string, assembled: AssembledApplication) =>
  violation(
    "storage.secret-shared",
    `${key.what} is the value of ${name}, or a part of it: give the key a secret of its own — whoever is sent ${name} could open what is sealed under it`,
    [assembled.name],
  );

/** Refuses the start when a key stored data is sealed under is, or is held by, another secret, where a store gave one of the two. */
export function assertSealingValuesApart(
  assembled: AssembledApplication,
  secrets: ReadonlyMap<unknown, Secret>,
  processEnv: NodeJS.ProcessEnv,
): void {
  const given = assembled.secretBindings.flatMap((keyed): Given[] => {
    const secret = secrets.get(Reflect.get(keyed.contract, keyed.key));
    return secret === undefined
      ? []
      : [
          {
            keyed,
            variable: variableOfBinding(keyed),
            value: secret.reveal(),
            name: `the secret bound to ${keyed.key}`,
          },
        ];
  });
  const bound = new Set(assembled.secretBindings.map(variableOfBinding));
  const ofProcess = processSecretsOf(assembled, processEnv, bound);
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
    // two secrets of the process are the rules' to compare, by their variables
    const others: readonly Compared[] = held === undefined ? given : [...given, ...ofProcess];
    const other = others.find((one) => !kin.has(one.variable) && givesAway(one.value, value));
    return other === undefined ? [] : [sharedValue(key, other.name, assembled)];
  });
  throwIfAny(violations, []);
}
