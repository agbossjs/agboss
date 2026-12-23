import { valueOf, withoutComment, YamlUnsupported, type Parsed } from "./yaml-scalar.js";

/**
 * A reader of the YAML subset manifests are written in (#1617): block maps and lists, flow lists and maps, quoted and plain
 * scalars, comments and `---` documents — or JSON. No block scalars (`|`, `>`), anchors or tags: a manifest that uses one is
 * `problem`, not a guess.
 */
export interface ManifestRead {
  readonly documents: readonly Parsed[];
  readonly problem?: string;
}

interface Line {
  readonly indent: number;
  readonly text: string;
}

const KEY = /^("[^"]*"|'[^']*'|[^\s"'[{-][^:]*|-[^\s:][^:]*):(?:\s+(.*))?$/;

const isList = (line: Line): boolean => line.text === "-" || line.text.startsWith("- ");

class Cursor {
  at = 0;
  constructor(readonly lines: Line[]) {}
  get line(): Line | undefined {
    return this.lines[this.at];
  }
}

function listAt(cursor: Cursor, indent: number): Parsed[] {
  const items: Parsed[] = [];
  for (let line = cursor.line; line?.indent === indent && isList(line); line = cursor.line) {
    const rest = line.text.slice(1).trimStart();
    const inner = indent + (line.text.length - rest.length);
    if (rest === "") {
      cursor.at += 1;
      items.push(blockAt(cursor, indent));
    } else if (KEY.test(rest) && !rest.startsWith("[") && !rest.startsWith("{")) {
      cursor.lines[cursor.at] = { indent: inner, text: rest } as Line;
      items.push(mapAt(cursor, inner));
    } else {
      cursor.at += 1;
      items.push(valueOf(rest));
    }
  }
  return items;
}

function mapAt(cursor: Cursor, indent: number): { [key: string]: Parsed } {
  const map: { [key: string]: Parsed } = {};
  for (let line = cursor.line; line?.indent === indent && !isList(line); line = cursor.line) {
    const match = KEY.exec(line.text);
    if (match === null) throw new YamlUnsupported(`"${line.text}"`);
    const key = String(valueOf(match[1] ?? ""));
    const rest = match[2] ?? "";
    cursor.at += 1;
    map[key] = rest === "" ? blockAt(cursor, indent) : valueOf(rest);
  }
  return map;
}

/** The block that follows a key or a dash at `parent`: deeper than it, or a list at the same indent. */
function blockAt(cursor: Cursor, parent: number): Parsed {
  const next = cursor.line;
  if (next === undefined) return null;
  if (next.indent > parent)
    return isList(next) ? listAt(cursor, next.indent) : mapAt(cursor, next.indent);
  return next.indent === parent && isList(next) ? listAt(cursor, parent) : null;
}

const linesOf = (text: string): Line[] =>
  text
    .split("\n")
    .map((raw) => withoutComment(raw.replace(/\r$/, "")))
    .filter((raw) => raw.trim() !== "")
    .map((raw) => ({ indent: raw.length - raw.trimStart().length, text: raw.trim() }));

function documentOf(text: string): Parsed | undefined {
  const lines = linesOf(text);
  const [first] = lines;
  if (first === undefined) return undefined;
  const cursor = new Cursor(lines);
  const value = isList(first) ? listAt(cursor, first.indent) : mapAt(cursor, first.indent);
  if (cursor.line !== undefined) throw new YamlUnsupported(`"${cursor.line.text}"`);
  return value;
}

/** The documents of `text`: JSON (an object, or a list of objects) or YAML (`---` separated). */
export function readManifests(text: string): ManifestRead {
  const trimmed = text.trim();
  try {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed) as Parsed;
      return { documents: Array.isArray(parsed) ? parsed : [parsed] };
    }
    const documents = text.split(/^---\s*$/m).flatMap((part) => documentOf(part) ?? []);
    return { documents };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { documents: [], problem: reason };
  }
}
