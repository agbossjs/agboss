import { dirname, relative, resolve } from "node:path";
import { evalSuiteOf, writtenCasesOf, type FoundEvalSuite } from "@agboss/core/internal";
import { commandLineOf } from "../cli/command-line.js";
import { readSource, type DatasetSource } from "./migrate-cases-files.js";
import { refused, type MigrateCasesResult } from "./migrate-cases-types.js";
import {
  migrateRecords,
  namesAfter,
  type CaseTransform,
  type RecordOutcome,
} from "./migrate-cases-transform.js";

/** A dataset in the plan: where it is, what it read and what the transform made of it (#1031). */
export interface PlannedDataset {
  readonly suite: string;
  readonly path: string;
  readonly source: DatasetSource;
  readonly outcomes: readonly RecordOutcome[];
}

/** One dataset of a suite, transformed in memory; any problem refuses the whole migration. */
async function planOne(
  suite: string,
  file: string,
  path: string,
  root: string,
  transform: CaseTransform,
): Promise<PlannedDataset> {
  const shown = relative(root, file) || path;
  const source = readSource(file, root);
  if ("problem" in source)
    throw refused("eval.migration-invalid", `${suite}: the dataset ${shown} ${source.problem}`);
  const outcomes = await migrateRecords(source.records, transform, { suite, dataset: shown });
  if ("problem" in outcomes) throw refused("eval.migration-invalid", outcomes.problem);
  return { suite, path: shown, source, outcomes };
}

/** The names a suite would have twice: among its datasets, or with a case written in its source. */
function clashesOf(own: readonly PlannedDataset[], written: readonly { name: string }[]): string[] {
  const names = namesAfter(own.flatMap((one) => one.outcomes));
  const inSource = names.names.filter((name) => written.some((one) => one.name === name));
  return [...new Set([...names.twice, ...inSource])].sort();
}

/** The datasets of the suites, transformed in memory, and the suites that keep cases in their source. */
export async function plan(
  suites: readonly FoundEvalSuite[],
  root: string,
  transform: CaseTransform,
): Promise<{
  readonly planned: readonly PlannedDataset[];
  readonly inline: MigrateCasesResult["inlineSuites"];
}> {
  const planned: PlannedDataset[] = [];
  const inline: { suite: string; cases: number; nextCommand: string }[] = [];
  const taken = new Map<string, string>();
  for (const found of suites) {
    const written = writtenCasesOf(found.suite) ?? [];
    if (written.length > 0)
      inline.push({
        suite: found.name,
        cases: written.length,
        nextCommand: commandLineOf("eval extract-cases", [["suite", found.name]]),
      });
    const own: PlannedDataset[] = [];
    for (const path of evalSuiteOf(found.suite)?.casesFrom ?? []) {
      const file = resolve(dirname(found.file), path);
      const other = taken.get(file);
      if (other !== undefined)
        throw refused(
          "eval.migration-invalid",
          `${path} is named by ${other} and ${found.name}: migrate one suite at a time (--suite)`,
        );
      taken.set(file, found.name);
      own.push(await planOne(found.name, file, path, root, transform));
    }
    const clash = clashesOf(own, written);
    if (clash.length > 0)
      throw refused(
        "eval.migration-invalid",
        `${found.name}: the migration would leave a case name twice: ${clash.join(", ")}`,
      );
    planned.push(...own);
  }
  return { planned, inline };
}
