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
export function scalarOf(text: string): Parsed {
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

/** A flow collection (`[a, b]`, `{a: b}`) at `from`: its value and the index after it. */
function flowAt(text: string, from: number): [Parsed, number] {
  const open = text.charAt(from);
  const isList = open === "[";
  const closing = isList ? "]" : "}";
  const list: Parsed[] = [];
  const map: { [key: string]: Parsed } = {};
  let at = from + 1;
  const skip = (): void => {
    while (/[\s,]/.test(text.charAt(at))) at += 1;
  };
  for (skip(); at < text.length && text.charAt(at) !== closing; skip()) {
    let key: string | undefined;
    if (!isList) {
      const colon = text.indexOf(":", at);
      key = String(scalarOf(text.slice(at, colon).trim()));
      at = colon + 1;
      skip();
    }
    let item: Parsed;
    if (text.charAt(at) === "[" || text.charAt(at) === "{") [item, at] = flowAt(text, at);
    else {
      const start = at;
      if (text.charAt(at) === '"' || text.charAt(at) === "'") at = closeOf(text, at);
      else while (at < text.length && !/[,\]}]/.test(text.charAt(at))) at += 1;
      item = scalarOf(text.slice(start, at).trim());
    }
    if (key === undefined) list.push(item);
    else map[key] = item;
  }
  return [isList ? list : map, at + 1];
}

/** A value written on one line: a flow collection or a scalar. */
export function valueOf(text: string): Parsed {
  if (text.startsWith("[") || text.startsWith("{")) return flowAt(text, 0)[0];
  return scalarOf(text);
}
