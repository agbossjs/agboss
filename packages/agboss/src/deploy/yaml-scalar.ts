/** The scalars and the flow collections of the YAML subset `yaml-read.ts` reads (#1617). */
export type Parsed = string | number | boolean | null | Parsed[] | { [key: string]: Parsed };

export class YamlUnsupported extends Error {}

/** `text` with its trailing comment removed: a `#` after a space, outside quotes. */
export function withoutComment(text: string): string {
  let quote = "";
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (at === 0 || /\s/.test(text.charAt(at - 1))))
      return text.slice(0, at).trimEnd();
  }
  return text.trimEnd();
}

/** One scalar: a quoted string, a number, a boolean, null or a plain string. */
export function scalarOf(text: string): string | number | boolean | null {
  if (text.startsWith('"')) return JSON.parse(text) as string;
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (text === "null" || text === "~" || text === "") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^[|>&*!]/.test(text))
    throw new YamlUnsupported(`"${text}" (block scalars, anchors and tags)`);
  return text;
}

/** The index after the quoted text that opens at `from`. */
const closeOf = (text: string, from: number): number => {
  const quote = text.charAt(from);
  let at = from + 1;
  while (at < text.length && text.charAt(at) !== quote) at += text.charAt(at) === "\\" ? 2 : 1;
  return at + 1;
};

const malformed = (text: string): YamlUnsupported =>
  new YamlUnsupported(`"${text}" (a flow list or map that is not closed on its line)`);

const isFlow = (text: string, at: number): boolean => /[[{]/.test(text.charAt(at));

/** The index of the first character at or after `from` that `blank` does not take. */
const past = (blank: RegExp, text: string, from: number): number => {
  let at = from;
  while (blank.test(text.charAt(at))) at += 1;
  return at;
};

/** The item of a flow collection at `from` — a collection, a quoted or a plain scalar — and the index after it. */
function itemAt(text: string, from: number): [Parsed, number] {
  if (isFlow(text, from)) return flowAt(text, from);
  const isQuoted = /["']/.test(text.charAt(from));
  const end = isQuoted ? closeOf(text, from) : past(/[^,\]}]/, text, from);
  return [scalarOf(text.slice(from, end).trim()), end];
}

/** The `key:` of a flow map at `from` and the index after its colon. */
function keyAt(text: string, from: number): [string, number] {
  const colon = text.indexOf(":", from);
  if (colon === -1) throw malformed(text);
  return [String(scalarOf(text.slice(from, colon).trim())), colon + 1];
}

/** A flow collection (`[a, b]`, `{a: b}`) at `from`: its value and the index after it. */
function flowAt(text: string, from: number): [Parsed, number] {
  const isList = text.charAt(from) === "[";
  const closing = isList ? "]" : "}";
  const list: Parsed[] = [];
  const map: Record<string, Parsed> = {};
  let at = past(/[\s,]/, text, from + 1);
  while (text.charAt(at) !== closing) {
    // the end of the text, or the bracket of another collection: reading on would never move
    if (/^[\]}]?$/.test(text.charAt(at))) throw malformed(text);
    const [key, start] = isList ? ["", at] : keyAt(text, at);
    const [item, end] = itemAt(text, past(/\s/, text, start));
    if (isList) list.push(item);
    else map[key] = item;
    at = past(/[\s,]/, text, end);
  }
  return [isList ? list : map, at + 1];
}

/** A value written on one line: a flow collection or a scalar. */
export function valueOf(text: string): Parsed {
  if (!isFlow(text, 0)) return scalarOf(text);
  const [value, end] = flowAt(text, 0);
  if (text.slice(end).trim() !== "") throw malformed(text);
  return value;
}
