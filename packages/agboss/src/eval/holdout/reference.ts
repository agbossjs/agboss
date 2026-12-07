/**
 * The `holdoutReference` of a suite (#1468, decision 127): an immutable, content-addressed name of the set of hidden
 * cases, pinned in git per suite. `holdout:sha256:<hex>` names a set of the built-in filesystem store;
 * `<scheme>://<uri>@sha256:<hex>` names one an adapter (a bucket, an OCI registry, a private git tag) resolves. The digest is
 * the SHA-256 of the canonical content of the set, so a reference can never name content that was swapped.
 */

/** A reference taken apart. */
export interface HoldoutReference {
  /** `holdout` for the built-in store, else the adapter's scheme. */
  readonly scheme: string;
  /** The adapter's address; none for the built-in store. */
  readonly uri?: string;
  /** The SHA-256 of the set's canonical content, in lower-case hex. */
  readonly digest: string;
}

/** Longer than any address: a reference is read from git, never taken without a bound. */
const MAX_LENGTH = 2048;

// the patterns sit in functions: a mutant of a module-level constant runs before any test is chosen, and none kills it there
const localPattern = (): RegExp => /^holdout:sha256:([0-9a-f]{64})$/u;
const remotePattern = (): RegExp => /^([a-z][a-z0-9+.-]*):\/\/(\S+)@sha256:([0-9a-f]{64})$/u;

/** Whether `text` has a control character: a reference is read from git and never carries one. */
function hasControl(text: string): boolean {
  return Array.from(text).some((char) => {
    const code = char.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}

/** The built-in store's reference a text is, if it is one. */
function localOf(text: string): HoldoutReference | undefined {
  const digest = localPattern().exec(text)?.[1];
  return digest === undefined ? undefined : { scheme: "holdout", digest };
}

/** An adapter's reference a text is, if it is one: `holdout://…` would read as the built-in store's name, so it is not an adapter's. */
function remoteOf(text: string): HoldoutReference | undefined {
  const found = remotePattern().exec(text);
  return found === null || found[1] === "holdout"
    ? undefined
    : { scheme: String(found[1]), uri: String(found[2]), digest: String(found[3]) };
}

/** The reference a text names; undefined when it is no reference (a mutable name, a short digest, an upper-case one). */
export function parseHoldoutReference(text: string): HoldoutReference | undefined {
  return text.length > MAX_LENGTH || hasControl(text)
    ? undefined
    : (localOf(text) ?? remoteOf(text));
}

/** The built-in store's reference of a digest. */
export const holdoutReferenceOf = (digest: string): string => `holdout:sha256:${digest}`;
