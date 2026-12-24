import { MASK_FAILED } from "./detector-timeout.js";

/**
 * What a mask leaves in a text, for whoever has to tell it again: the one definition of its forms. A label is a PII kind's id, a
 * policy's name or a field's name in kebab case (`fieldLabelOf`), and a field may have any name a class member has: `national_id`,
 * `$ref`, `größe`. Patterns made of these sources need the `u` flag.
 */

/** What a label that is still being written may be: `<3` may become `<3ds-card:7f3a91c2d4e5b608>`. */
export const LABEL_START = String.raw`(?:(?!\p{Lu})[\p{ID_Continue}$])(?:(?!\p{Lu})[\p{ID_Continue}$\-])*`;
/** The label of a placeholder or token. A label has a letter, so `<10:123456>` is text. It is written in small letters, so `<Email:7f3a91>` is text too; to accept one, read the text in small letters (no `i` flag: `\p{Lu}` would match every letter). */
export const MASK_LABEL = String.raw`(?=[\p{ID_Continue}$\-]*\p{L})${LABEL_START}`;
/** `<email>`, with the label captured: every value of a kind looks the same. */
export const PLACEHOLDER_FORM = `<(${MASK_LABEL})>`;
/** `<email:7f3a91c2d4e5b608>`, with the label and the digest captured: one token per value. */
export const TOKEN_FORM = `<(${MASK_LABEL}):([0-9a-f]{6,64})>`;
/** What every partial mask leaves (`•••• 4242`, `d•••@acme.com`). */
export const PARTLY_HIDDEN = "•••";

const PLACEHOLDER = new RegExp(PLACEHOLDER_FORM, "u");
const TOKEN = new RegExp(TOKEN_FORM, "u");

/** Whether a text holds something a mask made alike for two different values: equal texts prove nothing. */
export const hasAlikeMask = (text: string): boolean =>
  PLACEHOLDER.test(text) || text.includes(PARTLY_HIDDEN) || text.includes(MASK_FAILED);

/** Whether a text holds anything a mask left. A text that only looks like it (`<b>`) counts: for a caller that refuses in doubt. */
export const hasMaskLeft = (text: string): boolean => hasAlikeMask(text) || TOKEN.test(text);
