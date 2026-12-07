import { dirname, resolve } from "node:path";
import type { Class } from "../components/injection.js";
import type { EvalCase } from "../eval/suite/cases.js";
import { MAX_DATASET_RECORDS, readDatasetRecords } from "../eval/suite/dataset-records.js";
import { evalSuiteOf, withDatasetCases } from "../eval/suite/eval-suite.decorator.js";

/**
 * The records of the datasets a loaded `@EvalSuite` names with `casesFrom` (#888), added to its cases: read by the one reader
 * the gate's source digest reads with (`readDatasetRecords`), relative to the suite's file, inside the project `root`. A dataset
 * that cannot be read as data, or a record with no text `name`, leaves the suite with no datasets' cases and the reason on it
 * (`datasetProblem`): `checkEvalSuite` refuses it, naming the suite and the file, never a value of it.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why a dataset's records cannot be the suite's cases; none when they can. */
function problemOf(path: string, records: readonly unknown[], taken: number): string | undefined {
  if (taken + records.length > MAX_DATASET_RECORDS)
    return `the dataset ${path} makes more than the ${String(MAX_DATASET_RECORDS)} records that are read`;
  const unnamed = records.some(
    (record) => !isRecord(record) || typeof record.name !== "string" || record.name === "",
  );
  return unnamed ? `the dataset ${path} has a record with no text name` : undefined;
}

/** Gives the suite its datasets' cases; a suite with no `casesFrom` is left as it is. */
export function loadDatasetCases(suite: Class, file: string, root: string): void {
  const meta = evalSuiteOf(suite);
  if (meta?.casesFrom === undefined) return;
  const cases: EvalCase[] = [];
  for (const path of meta.casesFrom) {
    const read = readDatasetRecords(resolve(dirname(file), path), root);
    const why =
      "problem" in read
        ? `the dataset ${path} ${read.problem}`
        : problemOf(path, read.records, cases.length);
    if (why !== undefined) {
      withDatasetCases(suite, [], `${meta.name}: ${why} (casesFrom)`);
      return;
    }
    if ("records" in read) cases.push(...(read.records as readonly EvalCase[]));
  }
  withDatasetCases(suite, cases);
}
