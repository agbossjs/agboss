import { canonicalDigest, withoutKey } from "./canonical.js";

/**
 * The pure identity digests of a judge's prompt and model (#1466, decision 69): delivered here on the
 * shared source analysis and reused as they are by the build manifest (#1461) and the eval cache key
 * (#863). Each takes parts the caller has already resolved (a template read, a prompt rendered, a
 * profile resolved) so this file reads no file and calls no model.
 */

/** What a prompt is made of. */
export interface PromptIdentity {
  /** The digest of the template as written (its parts and variable slots). */
  readonly templateDigest: string;
  /** The digest of the variables' declarations (names and types, not values). */
  readonly variablesDigest: string;
  /** The digest of the prompt rendered on its fixed sample input. */
  readonly renderedPromptDigest: string;
  /** The `schemaHash` of the DTO the model answers as. */
  readonly schemaHash: string;
}

const requireText = (what: string, value: string): void => {
  if (value === "") throw new TypeError(`[eval.identity-incomplete] ${what} is empty`);
};

/** The digest of a prompt's identity: any of its four parts changing changes it. */
export function promptIdentityDigest(identity: PromptIdentity): string {
  requireText("promptIdentity.templateDigest", identity.templateDigest);
  requireText("promptIdentity.variablesDigest", identity.variablesDigest);
  requireText("promptIdentity.renderedPromptDigest", identity.renderedPromptDigest);
  requireText("promptIdentity.schemaHash", identity.schemaHash);
  return canonicalDigest({
    templateDigest: identity.templateDigest,
    variablesDigest: identity.variablesDigest,
    renderedPromptDigest: identity.renderedPromptDigest,
    schemaHash: identity.schemaHash,
  });
}

/** One model of a judge's chain, as a profile resolved it. */
export interface ModelHop {
  readonly provider: string;
  readonly dialect?: string;
  readonly model: string;
  /** A provider's pinned or observed version of the model (`modelSnapshot` of the model settings). */
  readonly modelSnapshot?: string;
  readonly generationParameters?: Readonly<Record<string, unknown>>;
  /** Transport only: lives in the runtime configuration and the eval-cache key, never in a surface. */
  readonly endpoint?: string;
}

/** What a model is: its own hop and the hops it falls back to, in order. */
export interface ModelIdentity extends ModelHop {
  readonly fallbackChain?: readonly ModelHop[];
}

const hopOf = (hop: ModelHop): ModelHop => withoutKey(hop, "endpoint") as ModelHop;

/**
 * The digest of a model's identity: provider, dialect, model, snapshot, generation parameters and the
 * fallback chain — and never an `endpoint`, on the primary or on any hop, so a proxy's URL changing
 * needs no new signature.
 */
export function modelIdentityDigest(identity: ModelIdentity): string {
  requireText("modelIdentity.provider", identity.provider);
  requireText("modelIdentity.model", identity.model);
  return canonicalDigest({
    ...hopOf(identity),
    fallbackChain: (identity.fallbackChain ?? []).map(hopOf),
  });
}
