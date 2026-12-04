import { dirname, resolve } from "node:path";
import { parseDocument } from "yaml";
import { canonicalJson, sha256Hex } from "@agboss/core/internal";
import { dataFileOf, fileLine } from "./data-files.js";
import { stringOf, unwrapped } from "./suite-options.js";
import { problemOf, type Run } from "./types.js";
import ts from "typescript";

/**
 * The cases a suite reads from a dataset (`casesFrom`, #888; decision 117, rule 3): JSONL or YAML records, read as data and
 * never loaded. Each record has a digest of its own — its canonical text, the files it names with `fileFrom`, the suite's
 * cassettes — so a record added on a branch changes no other item, and the file's path, the order of its records and its
 * formatting change nothing (#1466 AC2, #1467 AC12). A record changed, removed or added changes or adds an item.
 */

/** One record of a dataset, with its digest. */
export interface DatasetCase {
  readonly name: string;
  readonly digest: string;
}

/** The literal path or paths a `casesFrom` is written with; none when it is anything else. */
export function datasetPathsOf(expression: ts.Expression): readonly string[] | undefined {
  const inner = unwrapped(expression);
  const one = stringOf(inner);
  if (one !== undefined) return [one];
  if (!ts.isArrayLiteralExpression(inner)) return undefined;
  const paths = inner.elements.map((element) => stringOf(element));
  return paths.every((path) => path !== undefined) ? paths : undefined;
}

type Record_ = Readonly<Record<string, unknown>>;

const isPlain = (value: unknown): value is Record_ =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The records of a JSONL text: one JSON object a line, blank lines left out; any other line is an error. */
function jsonlOf(text: string): readonly unknown[] | string {
  const records: unknown[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      return `line ${String(index + 1)} is not JSON`;
    }
  }
  return records;
}

const notPlain = "is not plain YAML (a syntax error, an alias, a tag or a duplicate key)";

/** The records of a YAML text: one sequence of mappings, with no alias, no merge key and no duplicate key. */
function yamlOf(text: string): readonly unknown[] | string {
  const document = parseDocument(text, {
    uniqueKeys: true,
    merge: false,
    schema: "core",
  });
  if (document.errors.length > 0 || document.warnings.length > 0) return notPlain;
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    return notPlain;
  }
  return Array.isArray(value) ? (value as readonly unknown[]) : "is not a sequence of records";
}

/** The paths a record gives to `fileFrom`, at any depth, and whether one of them is not a text. */
function fileFromOf(value: unknown): {
  readonly paths: readonly string[];
  readonly dynamic: boolean;
} {
  const paths: string[] = [];
  let dynamic = false;
  const visit = (one: unknown): void => {
    if (Array.isArray(one)) one.forEach(visit);
    else if (isPlain(one))
      for (const [key, inner] of Object.entries(one)) {
        if (key !== "fileFrom") visit(inner);
        else if (typeof inner === "string") paths.push(inner);
        else dynamic = true;
      }
  };
  visit(value);
  return { paths, dynamic };
}

/** What a dataset's file says as records, or why it cannot be read as data. */
function recordsOf(run: Run, file: string, path: string): readonly unknown[] | string {
  const data = dataFileOf(run, file);
  if (data.kind !== "file") return data.kind === "absent" ? "is not there" : data.reason;
  const text = data.bytes.toString("utf8");
  const lower = path.toLowerCase();
  if (lower.endsWith(".jsonl")) return jsonlOf(text);
  return lower.endsWith(".yaml") || lower.endsWith(".yml")
    ? yamlOf(text)
    : "is neither JSONL nor YAML";
}

/** The digest of one record, or why it cannot be vouched for. */
function caseOf(
  run: Run,
  input: {
    readonly file: string;
    readonly suitePath: string;
    readonly cassettes: readonly string[];
  },
  record: unknown,
): DatasetCase | string {
  const name = isPlain(record) ? record.name : undefined;
  if (typeof name !== "string" || name === "") return "has a record with no text name";
  const attached = fileFromOf(record);
  if (attached.dynamic) return `names a fileFrom that is not a text, in ${name}`;
  let canonical: string;
  try {
    canonical = canonicalJson(record);
  } catch {
    return `has a record that is not plain data, ${name}`;
  }
  const attachments = attached.paths.map((one) =>
    fileLine(run, input.file, `file:${one}`, resolve(dirname(input.suitePath), one)),
  );
  const parts = ["dataset", sha256Hex(canonical), ...attachments, ...input.cassettes];
  return { name, digest: sha256Hex(parts.join("\n")) };
}

interface DatasetInput {
  readonly file: string;
  readonly suitePath: string;
  readonly paths: readonly string[];
  readonly cassettes: readonly string[];
  readonly limit: number;
}

/** Adds the cases of one dataset to `found`; why it cannot be vouched for, when it cannot. */
function addDataset(
  run: Run,
  input: DatasetInput,
  path: string,
  found: Map<string, DatasetCase>,
): string | undefined {
  const records = recordsOf(run, resolve(dirname(input.suitePath), path), path);
  if (typeof records === "string") return records;
  if (found.size + records.length > input.limit)
    return `has more than the ${String(input.limit)} records the gate reads`;
  for (const record of records) {
    const one = caseOf(run, input, record);
    if (typeof one === "string") return one;
    if (found.has(one.name)) return `has two records named ${one.name}`;
    found.set(one.name, one);
  }
  return undefined;
}

/**
 * The records of the datasets a suite names, each with its digest; none (and a problem) when any cannot be vouched for. A dataset
 * that is absent, a link, outside the project, not parseable, or a record with no text name or a name seen twice is a problem.
 */
export function datasetCasesOf(run: Run, input: DatasetInput): readonly DatasetCase[] | undefined {
  const found = new Map<string, DatasetCase>();
  for (const path of input.paths) {
    const why = addDataset(run, input, path, found);
    if (why !== undefined) {
      problemOf(run, input.file, `the dataset ${path} ${why}: its records are not digested`);
      return undefined;
    }
  }
  return [...found.values()];
}
