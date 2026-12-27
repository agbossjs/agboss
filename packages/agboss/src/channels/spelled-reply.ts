/**
 * The numbers and the JSON of a person's reply, taken as they are written or not at all: a value that says two things —
 * a key given twice, `1.000` (one, or one thousand) — or that a number cannot keep is refused, never decided for the person.
 */

const WHOLE = /^[+-]?\d+$/u;

/** One to three digits, a point, three digits: a thousand to half the world. `0.125` and `1234.500` are not. */
const GROUPED = /^[+-]?[1-9]\d{0,2}\.\d{3}$/u;

/** The digits a double keeps of any decimal. */
const KEPT_DIGITS = 15;

/** Whether the spelling reads as a decimal and as thousands. */
export const isGrouped = (spelled: string): boolean => GROUPED.test(spelled);

/** Whether a decimal has no more digits than the number keeps, and is not too small for one. */
function isKept(spelled: string, value: number): boolean {
  const parts = spelled.toLowerCase().split("e");
  // Stryker disable next-line StringLiteral: equivalent — split() always returns at least one element, so the fallback is never used
  const mantissa = parts[0] ?? "";
  const digits = mantissa.replace(/\D/gu, "").replace(/^0+|0+$/gu, "");
  return digits.length <= KEPT_DIGITS && (value !== 0 || digits === "");
}

/** The number `spelled` says, exactly; `undefined` when it says two, or one that would be changed. */
export function exactNumberOf(spelled: string): number | undefined {
  const value = Number(spelled);
  if (!Number.isFinite(value) || isGrouped(spelled)) return undefined;
  const isExact = WHOLE.test(spelled) ? Number.isSafeInteger(value) : isKept(spelled, value);
  return isExact ? value : undefined;
}

/** The strings, numbers and brackets of a valid JSON text; `:` after a string makes it a key. */
const TOKENS = /("(?:[^"\\]|\\.)*")(\s*:)?|-?\d[\d.eE+-]*|[{}]/gu;

/** `text` as JSON; a `SyntaxError` for no JSON, a key given twice in one object, or a number that is not exact. */
export function exactJsonOf(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // Stryker disable next-line ArrayDeclaration: equivalent — JSON.parse ensures every key is inside a `{` pushed onto this stack, so index 0 is never read
  const objects: Set<unknown>[] = [];
  for (const [token, string, colon] of text.matchAll(TOKENS)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (string === undefined) assertExact(token);
    else if (colon !== undefined) assertNew(JSON.parse(string), objects.at(-1));
  }
  return value;
}

function assertExact(spelled: string): void {
  if (exactNumberOf(spelled) === undefined)
    throw new SyntaxError("a number of the reply can be read in two ways, or is not kept exactly");
}

function assertNew(key: unknown, keys: Set<unknown> | undefined): void {
  // Stryker disable next-line OptionalChaining: equivalent — JSON.parse ensures every key belongs to an open `{` object on the stack
  if (keys?.has(key) === true) throw new SyntaxError("a key of the reply is given twice");
  // Stryker disable next-line OptionalChaining: equivalent — JSON.parse ensures every key belongs to an open `{` object on the stack
  keys?.add(key);
}
