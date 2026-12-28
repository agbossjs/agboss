import { isScalar, parseAllDocuments, visit, type Document } from "yaml";

/** A value of a manifest, by the type YAML gives it: `"5"` is a text and `5` a number. */
export type Parsed = string | number | boolean | null | Parsed[] | { [key: string]: Parsed };

/** The documents of a manifest file, or why it is none: never both, so nothing is judged by half of a file. */
export interface ManifestRead {
  readonly documents: readonly Parsed[];
  readonly problem?: string;
}

const unread = (problem: string): ManifestRead => ({ documents: [], problem });

/** The longest text that is parsed, in characters: a cluster takes an object of 1.5 MiB at most, and a file holds a few. */
const MAX_LENGTH = 4 * 1024 * 1024;

/** The first key a map of `document` has twice. The parser's own check compares each key with every other, which a map of many keys makes endless. */
function repeatedKeyOf(document: Document): string | undefined {
  let repeated: string | undefined;
  visit(document, {
    Map(_at, map) {
      const seen = new Set<string>();
      for (const { key } of map.items) {
        // a merge (`<<`) is a symbol, and there may be several
        if (!isScalar(key) || typeof key.value === "symbol") continue;
        const name = String(key.value);
        if (seen.has(name)) {
          repeated = name;
          return visit.BREAK;
        }
        seen.add(name);
      }
      return undefined;
    },
  });
  return repeated;
}

/** The first line of a parser's message: the rest is a picture of the source. */
const firstLineOf = (text: string): string =>
  text.split("\n")[0] ??
  // Stryker disable next-line StringLiteral: split("\n") always returns a non-empty array so [0] is never undefined
  "";

/** Why a parsed document is not read; `undefined` for one that is. */
function problemOf(document: Document.Parsed): string | undefined {
  const [found] = [...document.errors, ...document.warnings];
  if (found !== undefined) return firstLineOf(found.message);
  const repeated = repeatedKeyOf(document);
  if (repeated !== undefined) return `the key ${repeated} is given twice in one map`;
  const { version } = document.directives.yaml;
  return version === "1.2" ? undefined : `it asks for YAML ${version}, and YAML 1.2 is read`;
}

/**
 * Every document of `text`, YAML 1.2 (JSON is a subset of it) in the core schema (#1617). An error or a warning of the parser, a key
 * given twice, a file over `MAX_LENGTH`, a document that asks for another YAML version and an alias expanded beyond the parser's limit (a hostile
 * file) are a `problem`, never a guess. `<<` merges, as the tools that apply a manifest do. A file that is one list (a set
 * of ECS task definitions) is its items; an empty document is none.
 */
export function readManifests(text: string): ManifestRead {
  if (text.length > MAX_LENGTH)
    return unread(
      `it is longer than ${String(MAX_LENGTH / 1024 / 1024)} MiB: check the workloads in files of their own`,
    );
  try {
    const parsed = parseAllDocuments(text, {
      version: "1.2",
      // Stryker disable next-line StringLiteral: yaml Schema.js defaults falsy schema to 'core'
      schema: "core",
      merge: true,
      uniqueKeys: false,
    });
    const documents: Parsed[] = [];
    // no document at all is an empty stream, which has no items to walk
    // Stryker disable next-line ArrayDeclaration: parseAllDocuments always returns an array
    for (const document of Array.isArray(parsed) ? parsed : []) {
      const problem = problemOf(document);
      if (problem !== undefined) return unread(problem);
      const value = document.toJS() as Parsed;
      if (Array.isArray(value)) documents.push(...value);
      else if (value !== null) documents.push(value);
    }
    return { documents };
  } catch (error) {
    return unread(firstLineOf(error instanceof Error ? error.message : String(error)));
  }
}
