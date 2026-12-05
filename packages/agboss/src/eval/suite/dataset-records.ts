import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { parseDocument } from "yaml";

/**
 * The one reader of an `@EvalSuite`'s `casesFrom` dataset (#888, decision 117 rule 3): the loader that runs the cases and the
 * gate's static source digest (`agboss gate check --pr`) both read the file through `readDatasetRecords`, so they cannot see
 * two different sets of records. A dataset is data: JSONL (one JSON object a line, blank lines left out) or YAML (one sequence
 * of mappings, no alias, tag, merge key or duplicate key). Nothing in it is ever loaded as code. A link, a path outside the
 * project, anything that is not a regular file is refused.
 */

/** More records than any suite has: neither a run nor the gate reads a dataset without end. */
export const MAX_DATASET_RECORDS = 20_000;

/** What a dataset says: its records, or why it cannot be read as data (never a text of the file). */
export type DatasetRead = { readonly records: readonly unknown[] } | { readonly problem: string };

const notPlainYaml = "is not plain YAML (a syntax error, an alias, a tag or a duplicate key)";

const isWithin = (dir: string, path: string): boolean => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** The records of a JSONL text. */
function jsonlOf(text: string): readonly unknown[] | string {
  const records: unknown[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === "") continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      return `line ${String(index + 1)} is not JSON`;
    }
  }
  return records;
}

/** The records of a YAML text. */
function yamlOf(text: string): readonly unknown[] | string {
  const document = parseDocument(text, { uniqueKeys: true, merge: false, schema: "core" });
  if (document.errors.length > 0 || document.warnings.length > 0) return notPlainYaml;
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    return notPlainYaml;
  }
  // an empty file, or one of comments only, holds no records, as an empty JSONL does
  if (value === null) return [];
  return Array.isArray(value) ? (value as readonly unknown[]) : "is not a sequence of records";
}

/** The records a dataset text holds, read by the extension of `path`. */
export function parseDatasetRecords(path: string, text: string): DatasetRead {
  const lower = path.toLowerCase();
  const read = lower.endsWith(".jsonl")
    ? jsonlOf(text)
    : lower.endsWith(".yaml") || lower.endsWith(".yml")
      ? yamlOf(text)
      : "is neither JSONL nor YAML";
  if (typeof read === "string") return { problem: read };
  return read.length > MAX_DATASET_RECORDS
    ? { problem: `has more than the ${String(MAX_DATASET_RECORDS)} records that are read` }
    : { records: read };
}

const codeOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;

/** The records of the dataset file at the absolute path `file`, which must lie in the project `root` and be neither a link nor a link's target outside it. */
export function readDatasetRecords(file: string, root: string): DatasetRead {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { problem: "cannot be read" };
  }
  if (!isWithin(root, file) && !isWithin(realRoot, file))
    return { problem: "is outside the project" };
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return { problem: "is a symbolic link" };
    if (!stat.isFile()) return { problem: "is not a regular file" };
    if (!isWithin(realRoot, realpathSync(file))) return { problem: "is outside the project" };
    return parseDatasetRecords(file, readFileSync(file, "utf8"));
  } catch (error) {
    return { problem: codeOf(error) === "ENOENT" ? "is not there" : "cannot be read" };
  }
}
