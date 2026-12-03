/**
 * What a partial mask left visible (`mask({ keepFirst, keepLast })` → `ab•••• 34`, `mask({ keepDomain })` →
 * `d•••@acme.com`), read back from the masked text: a surrogate keeps it where its format allows,
 * so a value shown as `•••• 4242` stays one that ends in 4242.
 */
export interface KeptPart {
  readonly first: string;
  readonly last: string;
  /** The domain an email kept (`acme.com`), with the first character of its local part in `first`. */
  readonly domain?: string;
}

const HIDDEN = "••••";
const HIDDEN_LOCAL = "•••";

/** The visible parts of a `keepFirst` / `keepLast` / `keepDomain` mask; none for text that is no such mask. */
export function keptPartOf(masked: string): KeptPart | undefined {
  const local = masked.indexOf(`${HIDDEN_LOCAL}@`);
  if (local >= 0 && !masked.includes(HIDDEN))
    return {
      first: masked.slice(0, local),
      last: "",
      domain: masked.slice(local + HIDDEN_LOCAL.length + 1),
    };
  const at = masked.indexOf(HIDDEN);
  if (at < 0) return undefined;
  return { first: masked.slice(0, at), last: masked.slice(at + HIDDEN.length).trim() };
}
