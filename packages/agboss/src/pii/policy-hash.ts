import type { Class } from "../components/injection.js";
import { isModelProviderClass, modelProviderOf } from "../models/model-provider.decorator.js";
import { isCustomPolicy } from "./pii-policy.decorator.js";
import { PiiKeyPurpose, purposeDigestOf } from "./key-hierarchy.js";
import type { RuntimePiiPolicy } from "./runtime-policy.js";

/** What a policy set's hashes (the fingerprint, the file-cache digest) are made of (#1346). */

/** `JSON.stringify`'s replacer: a regex as its source and flags, not `{}` (two patterns never collide). */
export const hashableOf = (_key: string, value: unknown): unknown =>
  value instanceof RegExp ? { source: value.source, flags: value.flags } : value;

/** What names a policy's model provider in a hash: the `@ModelProvider`'s name; none when left to the cascade. */
export const providerIdOf = (provider: Class | undefined): string | null =>
  provider === undefined
    ? null
    : isModelProviderClass(provider)
      ? modelProviderOf(provider).name
      : provider.name;

/**
 * The policies as hashed: their rules or action, model detection (its model and the provider serving it)
 * and file action. Hash the result with `hashableOf`.
 */
export const hashedPoliciesOf = (policies: readonly RuntimePiiPolicy[]): readonly unknown[] =>
  policies.map(({ meta, detector }) => ({
    name: meta.name,
    masks: isCustomPolicy(meta) ? meta.action : meta.rules,
    // the model and provider the cascade resolved, else (a unit, no cascade) the policy's own
    model: isCustomPolicy(meta) ? null : (detector?.model ?? meta.model ?? null),
    modelProvider: isCustomPolicy(meta)
      ? null
      : (detector?.modelProvider ?? providerIdOf(meta.modelProvider)),
    files: meta.files ?? null,
  }));

/**
 * Each policy's own token key as a key id, never the key: another key is other tokens, so another
 * fingerprint. Under the keys being rotated out (`isPrevious`), a policy's `previousKey`.
 */
export const policyKeyIdsOf = (
  policies: readonly RuntimePiiPolicy[],
  isPrevious: boolean,
): readonly string[] =>
  policies.map((policy) =>
    purposeDigestOf(
      isPrevious ? (policy.previousKey ?? policy.key) : policy.key,
      PiiKeyPurpose.KeyId,
      "",
    ),
  );
