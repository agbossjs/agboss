import { appendFileSync } from "node:fs";

/**
 * How a fuzz or chaos run reaches `agboss test --json` (#1625): the CLI names a file in `AGBOSS_TEST_SUMMARY_FILE`,
 * each run appends one JSON line to it, the CLI reads the lines back into the envelope. Nothing is written when the
 * variable is unset — an ordinary test run — and a summary holds counts, codes and names, never a value of the run.
 */

/** The variable the CLI sets: the file the suites append their summaries to. */
export const TEST_SUMMARY_FILE_ENV_VARIABLE = "AGBOSS_TEST_SUMMARY_FILE";

/** What a line of the file says: which fuzzer or chaos run, and its summary. */
export interface TestSummaryLine {
  readonly kind: "fuzz" | "chaos";
  readonly summary: object;
}

/** Appends `summary` to the CLI's file; no file named, nothing done. A file that cannot be written is the run's failure. */
export function recordTestSummary(
  kind: TestSummaryLine["kind"],
  summary: object,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const file = env[TEST_SUMMARY_FILE_ENV_VARIABLE];
  if (file === undefined || file === "") return;
  const line: TestSummaryLine = { kind, summary };
  appendFileSync(file, `${JSON.stringify(line)}\n`);
}
