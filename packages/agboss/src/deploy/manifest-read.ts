import { parseAllDocuments } from "yaml";

/** A value of a manifest, by the type YAML gives it: `"5"` is a text and `5` a number. */
export type Parsed = string | number | boolean | null | Parsed[] | { [key: string]: Parsed };

/** The documents of a manifest file, or why it is none: never both, so nothing is judged by half of a file. */
export interface ManifestRead {
  readonly documents: readonly Parsed[];
  readonly problem?: string;
}

const unread = (problem: string): ManifestRead => ({ documents: [], problem });

/** The first line of a parser's message: the rest is a picture of the source. */
const firstLineOf = (text: string): string => text.split("\n")[0] ?? "";

/**
 * Every document of `text`, YAML 1.2 (JSON is a subset of it) in the core schema (#1617). An error or a warning of the parser, a key
 * given twice, a document that asks for another YAML version and an alias expanded beyond the parser's limit (a hostile
 * file) are a `problem`, never a guess. `<<` merges, as the tools that apply a manifest do. A file that is one list (a set
 * of ECS task definitions) is its items; an empty document is none.
 */
export function readManifests(text: string): ManifestRead {
  try {
    const parsed = parseAllDocuments(text, { version: "1.2", schema: "core", merge: true });
    const documents: Parsed[] = [];
    // no document at all is an empty stream, which has no items to walk
    for (const document of Array.isArray(parsed) ? parsed : []) {
      const [found] = [...document.errors, ...document.warnings];
      if (found !== undefined) return unread(firstLineOf(found.message));
      const version = document.directives.yaml.version;
      if (version !== "1.2") return unread(`it asks for YAML ${version}, and YAML 1.2 is read`);
      const value = document.toJS() as Parsed;
      if (Array.isArray(value)) documents.push(...value);
      else if (value !== null) documents.push(value);
    }
    return { documents };
  } catch (error) {
    return unread(firstLineOf(error instanceof Error ? error.message : String(error)));
  }
}
