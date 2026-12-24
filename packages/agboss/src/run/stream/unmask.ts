import { LABEL_START, MASK_LABEL, TOKEN_FORM } from "../../pii/mask-forms.js";
import type { PiiTokenMap } from "../../pii/tokens.js";

/**
 * Reveals PII tokens in a model's stream (#1007) as `revealedText` does in its whole answer: a
 * token the run's map knows becomes its value; one it does not know — a hallucinated one — is never
 * shown as written, only as its kind (`<email>`). A `<` starts a candidate that is held only while
 * what follows is still a prefix of `<label:hex>` (`TOKEN_FORM`), so the text
 * around it is not delayed: any other character flushes the candidate as it was written.
 */

/** A buffer of two characters or more that is still a prefix of a token (`<` alone is never tested). */
const PREFIX = new RegExp(`^<(?:${LABEL_START}|${MASK_LABEL}:[0-9a-f]{0,64})$`, "u");
/** A complete token, its label captured. */
const COMPLETE = new RegExp(`^${TOKEN_FORM}$`, "u");

/** Whether `text` is still a prefix of a token (the anchors are the whole text's, tested apart from the reader). */
export const isTokenPrefix = (text: string): boolean => PREFIX.test(text);

/** The label of `text` when it is a complete token, whole. */
export const tokenLabelOf = (text: string): string | undefined => COMPLETE.exec(text)?.[1];
/** The longest candidate held: `<` + a label + `:` + 64 hex digits + `>`, with room for the label. */
const LONGEST = 96;

export class Unmasker {
  #held = "";

  constructor(private readonly tokens: PiiTokenMap) {}

  /** The text that can be shown now, `text` being the next piece of the model's. */
  push(text: string): string {
    let shown = "";
    for (const character of text) shown += this.#read(character);
    return shown;
  }

  /** What is still held when the turn ends: an unclosed candidate is text. */
  end(): string {
    const rest = this.#held;
    this.#held = "";
    return rest;
  }

  #read(character: string): string {
    if (this.#held === "") {
      if (character !== "<") return character;
      this.#held = character;
      return "";
    }
    const next = this.#held + character;
    const label = tokenLabelOf(next);
    if (label !== undefined) {
      this.#held = "";
      return this.tokens[next] ?? `<${label}>`;
    }
    if (next.length <= LONGEST && isTokenPrefix(next)) {
      this.#held = next;
      return "";
    }
    // it cannot be a token: what was held is text, and this character is read again
    const flushed = this.#held;
    this.#held = "";
    return flushed + this.#read(character);
  }
}
