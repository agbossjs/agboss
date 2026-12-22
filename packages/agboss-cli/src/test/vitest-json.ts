/**
 * What `vitest run --reporter=json` writes (#1625), read into the part of it `agboss test` reports: per-file counts
 * and one record per failed test. The runner's own output is never passed on.
 */
import { CliError } from "../cli/errors.js";
import { field } from "../mcp-cli/record.js";

export interface TestFileResult {
  readonly file: string;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface TestFailure {
  readonly file: string;
  readonly test: string;
  readonly message: string;
  /** The code the failure's message names (`vcr.stale-cassette`, `test.cassette-missing`), when it names one. */
  readonly code?: string;
  /** The lines of the cassette diff the message carries (#1622): the request against the closest recording. */
  readonly cassetteDiff?: readonly string[];
}

export interface TestTotals {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface TestReport {
  readonly files: readonly TestFileResult[];
  readonly failures: readonly TestFailure[];
  readonly totals: TestTotals;
}

interface RawAssertion {
  readonly status?: string;
  readonly fullName?: string;
  readonly title?: string;
  readonly failureMessages?: readonly string[];
}

interface RawFile {
  readonly name?: string;
  readonly status?: string;
  readonly message?: string;
  readonly assertionResults?: readonly RawAssertion[];
}

const CASSETTE_CODES: readonly string[] = ["vcr.stale-cassette", "test.cassette-missing"];

/** The lines under the first of a cassette failure's message: the diff #1622 prints there. */
function diffLinesOf(message: string): readonly string[] | undefined {
  if (!CASSETTE_CODES.some((code) => message.includes(code))) return undefined;
  const lines = message
    .split("\n")
    .slice(1)
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  return lines.length === 0 ? undefined : lines;
}

/** One failure's record from the message of the runner. */
function failureOf(file: string, test: string, raw: string): TestFailure {
  const message = raw.split("\n    at ")[0] ?? raw;
  const code = CASSETTE_CODES.find((one) => message.includes(one));
  const diff = diffLinesOf(message);
  return {
    file,
    test,
    message,
    ...(code === undefined ? {} : { code }),
    ...(diff === undefined ? {} : { cassetteDiff: diff }),
  };
}

const relativeTo = (root: string, name: string): string =>
  name.startsWith(`${root}/`) ? name.slice(root.length + 1) : name;

/** The files of a vitest JSON report; `undefined` when it holds none. A text that is no JSON is a typed error. */
function rawFilesOf(text: string): readonly RawFile[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError("gate", "tests.failed", "the test runner's report is not JSON", {
      hint: "its output is on stderr",
    });
  }
  const results = field(parsed, "testResults");
  return Array.isArray(results) ? (results as readonly RawFile[]) : undefined;
}

/** One file of the report: its counts and its failures (a file that did not load has no tests: its message is the failure). */
function fileReportOf(
  raw: RawFile,
  root: string,
): { readonly result: TestFileResult; readonly failures: readonly TestFailure[] } {
  const file = relativeTo(root, raw.name ?? "?");
  const tests: readonly RawAssertion[] = raw.assertionResults ?? [];
  const count = (status: string): number => tests.filter((one) => one.status === status).length;
  const failed = tests
    .filter((one) => one.status === "failed")
    .map((one) =>
      failureOf(file, one.fullName ?? one.title ?? "?", (one.failureMessages ?? []).join("\n")),
    );
  const unloaded =
    raw.status === "failed" && tests.length === 0
      ? [failureOf(file, "(file)", raw.message ?? "the file failed to load")]
      : [];
  return {
    result: {
      file,
      passed: count("passed"),
      failed: count("failed"),
      skipped: tests.length - count("passed") - count("failed"),
    },
    failures: [...failed, ...unloaded],
  };
}

/** The report of a vitest JSON file; `undefined` when the JSON is no such report. */
export function reportOf(text: string, root: string): TestReport | undefined {
  const raws = rawFilesOf(text);
  if (raws === undefined) return undefined;
  const parts = raws.map((raw) => fileReportOf(raw, root));
  const files = parts.map((part) => part.result);
  const failures = parts.flatMap((part) => part.failures);
  const sum = (key: "passed" | "failed" | "skipped"): number =>
    files.reduce((total, one) => total + one[key], 0);
  return {
    files,
    failures,
    totals: {
      passed: sum("passed"),
      failed: sum("failed") + failures.filter((one) => one.test === "(file)").length,
      skipped: sum("skipped"),
    },
  };
}
