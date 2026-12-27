import { quotedValueEndOf } from "./detectors/quoted-string.js";

/** The names of the `sensitive` fields, each with what a value of it is shown as. */
export type SensitiveNames = ReadonlyMap<string, (value: string) => string>;

const literal = (name: string): string => name.replace(/[$.*+?^{}()|[\]\\]/g, String.raw`\$&`);

/**
 * `"name": ` of the given names and how the value after it begins, as JSON writes them — at the top of a text, or escaped in a text
 * inside another (as many as 31 slashes: five texts deep). A `null` holds nothing and stays.
 */
const fieldsIn = (names: Iterable<string>): RegExp =>
  new RegExp(
    String.raw`(?<field>(?<slashes>\\{0,31})"(?<name>${[...names].map(literal).join("|")})\k<slashes>"\s*:\s*)` +
      String.raw`(?:(?<bare>-?\d[\d.eE+-]*|true|false)|(?<open>\\{0,31}")|(?<bracket>[[{]))`,
    "g",
  );

/** A bracket, or a quote with the backslashes before it: read once from their first, however many there are. */
const SIGN = /(?<!\\)\\*"|[[\]{}]/g;

/**
 * Where the list or object ends whose bracket stands at `start`, its strings written with `slashes` before their quotes: after its last
 * bracket, or where the text — or the string it is written in — was cut off.
 */
function bracketEndOf(text: string, start: number, slashes: number): number {
  const signs = new RegExp(SIGN.source, SIGN.flags);
  signs.lastIndex = start;
  let open = 0;
  for (let match = signs.exec(text); match !== null; match = signs.exec(text)) {
    const [sign] = match;
    if (sign.endsWith('"')) {
      // a quote of the string around: the value was cut off in it
      if (sign.length <= slashes) return match.index;
      const end = quotedValueEndOf(text, signs.lastIndex);
      if (!text.startsWith(sign, end)) return end;
      signs.lastIndex = end + sign.length;
    } else {
      // Stryker disable next-line AssignmentOperator: equivalent: negating the balance counter preserves `open === 0`
      open += "[{".includes(sign) ? 1 : -1;
      if (open === 0) return signs.lastIndex;
    }
  }
  return text.length;
}

/** A value the text writes after a field's name: what is shown of it, and where the text goes on. */
interface WrittenValue {
  readonly value: string;
  readonly end: number;
  /** What closes the placeholder: the value's own closing quote is not part of it. */
  readonly close: string;
}

/** The value after a match of `fieldsIn`. */
function valueAfter(text: string, match: RegExpExecArray): WrittenValue {
  const groups = match.groups ?? {};
  // Stryker disable next-line StringLiteral: equivalent: `slashes` is a mandatory capture group in fieldsIn
  const slashes = groups.slashes ?? "";
  const { bare, open } = groups;
  const start = match.index + match[0].length;
  if (bare !== undefined) return { value: bare, end: start, close: `${slashes}"` };
  if (open === undefined)
    return { value: "", end: bracketEndOf(text, start - 1, slashes.length), close: `${slashes}"` };
  const end = quotedValueEndOf(text, start);
  // the closing quote stays where it is; one that was cut off at the top of a text is written
  const close = end === text.length && open === '"' ? open : "";
  return { value: text.slice(start, end), end, close };
}

/**
 * What hides, in a text that is not JSON as a whole — a tool's answer cut at its `maxResultSize`, a history's line
 * (`start desk: {…}`) — the `sensitive` fields written in it as JSON: a text to its closing quote, a list or an object whole. Nothing
 * there tells the object a field is of, so its name is enough.
 */
export function textHiderOf(names: SensitiveNames): (text: string) => string {
  if (names.size === 0) return (text) => text;
  const { source, flags } = fieldsIn(names.keys());
  return (text) => {
    const fields = new RegExp(source, flags);
    let [shown, from] = ["", 0];
    for (let match = fields.exec(text); match !== null; match = fields.exec(text)) {
      const groups = match.groups ?? {};
      // Stryker disable next-line StringLiteral: equivalent: `field` is a mandatory capture group in fieldsIn
      const field = groups.field ?? "";
      // Stryker disable next-line StringLiteral: equivalent: `slashes` is a mandatory capture group in fieldsIn
      const slashes = groups.slashes ?? "";
      // Stryker disable next-line StringLiteral: equivalent: `name` is a mandatory capture group in fieldsIn
      const name = groups.name ?? "";
      const { value, end, close } = valueAfter(text, match);
      // Stryker disable next-line OptionalChaining: equivalent: fieldsIn only matches keys of `names`
      const masked = names.get(name)?.(value);
      // Stryker disable next-line StringLiteral: equivalent: fieldsIn only matches keys of `names`, so `masked` is always defined
      const placeholder = masked ?? "";
      shown += `${text.slice(from, match.index)}${field}${slashes}"${placeholder}${close}`;
      from = end;
      fields.lastIndex = end;
    }
    return shown + text.slice(from);
  };
}
