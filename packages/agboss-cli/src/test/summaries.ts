/**
 * What the fuzz and chaos suites of a project tell `agboss test --fuzz` / `--chaos` (#1625): each run appends one JSON
 * line to the file `AGBOSS_TEST_SUMMARY_FILE` names (the core's `recordTestSummary`), read back here into the envelope.
 * A summary is counts, codes and names — never a value of the run.
 */
import { CliError } from "../cli/errors.js";
import { field } from "../mcp-cli/record.js";

/** The variables of the contract with `@agboss/core/testing` (`FUZZ_ENV_VARIABLE`, `FUZZ_SEED_ENV_VARIABLE`, `CHAOS_ENV_VARIABLE`, `TEST_SUMMARY_FILE_ENV_VARIABLE`). */
export const FUZZ_VARIABLE = "AGBOSS_FUZZ";
export const SEED_VARIABLE = "AGBOSS_FUZZ_SEED";
export const CHAOS_VARIABLE = "AGBOSS_CHAOS";
export const SUMMARY_FILE_VARIABLE = "AGBOSS_TEST_SUMMARY_FILE";

export interface Summaries {
  readonly fuzz: readonly object[];
  readonly chaos: readonly object[];
}

const unreadable = (): CliError =>
  new CliError("gate", "tests.failed", "a fuzz or chaos summary of the tests is not JSON", {
    hint: "the suites write them with recordTestSummary of @agboss/core/testing",
  });

/** One line: its kind and summary. */
function lineOf(text: string): { readonly kind: string; readonly summary: object } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw unreadable();
  }
  const kind = field(parsed, "kind");
  const summary = field(parsed, "summary");
  if (typeof kind !== "string" || typeof summary !== "object" || summary === null)
    throw unreadable();
  return { kind, summary };
}

/** The summaries of the file's text (none when no suite wrote one), by kind. */
export function summariesOf(text: string | undefined): Summaries {
  const lines = (text ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(lineOf);
  const of = (kind: string): object[] =>
    lines.filter((line) => line.kind === kind).map((line) => line.summary);
  return { fuzz: of("fuzz"), chaos: of("chaos") };
}

/** How many violations the summaries name, over every run. */
export function violationCountOf(summaries: readonly object[]): number {
  return summaries.reduce<number>((total, one) => {
    const violations = field(one, "violations");
    return total + (Array.isArray(violations) ? violations.length : 0);
  }, 0);
}

/**
 * What a flag asked for and no run did: green tests are no proof of it. A project whose suites do not call the fuzzer
 * (or a named workflow whose tests do not) would otherwise pass `--fuzz` with nothing fuzzed.
 */
export function unprovenOf(
  asked: { readonly fuzz: boolean; readonly chaos: boolean },
  found: Summaries,
): readonly string[] {
  const nothing = (flag: string, call: string): string =>
    `--${flag}: no test that ran called ${call} of @agboss/core/testing, so nothing was verified by it`;
  return [
    ...(asked.fuzz && found.fuzz.length === 0 ? [nothing("fuzz", "fuzzWorkflowPaths")] : []),
    ...(asked.chaos && found.chaos.length === 0 ? [nothing("chaos", "verifyCrashRecovery")] : []),
  ];
}
