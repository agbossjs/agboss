import { TOKEN_FORM } from "./mask-forms.js";
import { normalisedValue, SHORT, type PiiTokenMap } from "./tokens.js";

/** From this length on a value is found inside a longer word, and in another spelling. */
const LONG = 8;

const quoted = (text: string): string => text.replace(/[$()*+./?[\\\]^{|}]/gu, String.raw`\$&`);

const inAnyCase = (char: string): string =>
  char === char.toUpperCase() ? quoted(char) : `[${char}${char.toUpperCase()}]`;

/** What finds the spellings that have one token (`normalisedValue`): an e-mail's letters, a number's separators, spaces. */
function spellingsOf(label: string, normalised: string): string {
  const chars = Array.from(normalised);
  if (label === "email") return chars.map(inAnyCase).join("");
  if (/^[+\d]+$/.test(normalised)) return chars.map(quoted).join(String.raw`[\s().\-]*`);
  return normalised
    .split(" ")
    .map(quoted)
    .join(String.raw`\s+`);
}

/** What finds a token's value: as it is held, or as it is spelled else; a short one as a whole word only. */
function patternOf(token: string, value: string): string {
  const label = token.slice(1, token.lastIndexOf(":"));
  const normalised = normalisedValue(label, value);
  const isSpelled = label === "email" || normalised.length >= LONG;
  const found = isSpelled ? `${quoted(value)}|${spellingsOf(label, normalised)}` : quoted(value);
  return value.length < LONG
    ? String.raw`(?<![\p{L}\p{N}])(${found})(?![\p{L}\p{N}])`
    : `(${found})`;
}

/** Whether 0.1.3 issued the token: its digests began at 6 digits, and no later one is shorter than `SHORT`. */
const isOf013 = (token: string): boolean =>
  token.length - token.lastIndexOf(":") - ":>".length < SHORT;

/**
 * The text with every value a token of 0.1.3 stands for put back to that token (#1609): what 0.1.3 revealed in it, undone. A
 * later token is not used: its version reveals nothing in signed thinking, so a value there is the model's own word. An execution
 * without a token of 0.1.3 has its text back to the letter.
 */
export function retokenisedText(text: string, tokens: PiiTokenMap): string {
  const known = Object.entries(tokens)
    // a value of one character would be found everywhere
    .filter(([token, value]) => isOf013(token) && value.length >= 2)
    .sort(([, first], [, second]) => second.length - first.length);
  if (known.length === 0) return text;
  const patterns = known.map(([token, value]) => patternOf(token, value));
  // a token is matched first and whole: its label or digest may hold a value; its form has two groups of its own
  const all = new RegExp([TOKEN_FORM, ...patterns].join("|"), "gu");
  return text.replace(all, (found: string, ...groups: unknown[]) => {
    const at = groups.slice(2, 2 + known.length).findIndex((group) => group !== undefined);
    return known[at]?.[0] ?? found;
  });
}
