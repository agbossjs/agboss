import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { stringify } from "yaml";
import { readDatasetRecords } from "@agboss/core/internal";
import { RecordChange, type RecordOutcome } from "./migrate-cases-transform.js";

/**
 * The datasets `agboss eval migrate-cases` reads and writes (#1031, #888): the one reader of `casesFrom` (`readDatasetRecords`: no
 * link, nothing outside the project, JSONL or plain YAML) gives the records; the text is read again only to keep a JSONL line a
 * migration did not change byte for byte, and a text that no longer says what the reader read is refused, not guessed.
 */

/** A dataset read for a migration. */
export interface DatasetSource {
  readonly file: string;
  readonly format: "jsonl" | "yaml";
  readonly text: string;
  readonly records: readonly unknown[];
}

/** The dataset at `file` inside `root`, or why it cannot be migrated. */
export function readSource(
  file: string,
  root: string,
): DatasetSource | { readonly problem: string } {
  const read = readDatasetRecords(file, root);
  if ("problem" in read) return { problem: read.problem };
  const text = readFileSync(file, "utf8");
  const format = file.toLowerCase().endsWith(".jsonl") ? "jsonl" : "yaml";
  if (format === "jsonl" && linesOf(text).length !== read.records.length)
    return { problem: "changed while it was read" };
  return { file, format, text, records: read.records };
}

/** The non-blank lines of a JSONL text, each with its place among all the lines. */
const linesOf = (text: string): readonly { readonly at: number; readonly line: string }[] =>
  text
    .split(/\r?\n/)
    .map((line, at) => ({ at, line }))
    .filter((one) => one.line.trim() !== "");

/** The text of a dataset after its outcomes: a JSONL line kept as it was unless its record moved, YAML written whole. */
export function textAfter(source: DatasetSource, outcomes: readonly RecordOutcome[]): string {
  if (source.format === "yaml") {
    const kept = outcomes.flatMap((one) =>
      one.change === RecordChange.Dropped || one.record === undefined ? [] : [one.record],
    );
    return stringify(kept, { lineWidth: 0 });
  }
  const replaced = new Map<number, string | undefined>();
  for (const [index, line] of linesOf(source.text).entries()) {
    const one = outcomes[index];
    if (one === undefined || one.change === RecordChange.Unchanged) continue;
    replaced.set(
      line.at,
      one.change === RecordChange.Dropped ? undefined : JSON.stringify(one.record),
    );
  }
  const eol = source.text.includes("\r\n") ? "\r\n" : "\n";
  return source.text
    .split(/\r?\n/)
    .flatMap((line, at) => (replaced.has(at) ? (replaced.get(at) ?? []) : [line]))
    .join(eol);
}

/** Writes the text whole: beside the file, then renamed over it, so a reader never sees half of it. */
export function writeWhole(file: string, text: string): void {
  const temporary = `${file}.migrating`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}
