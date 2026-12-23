/** #1625 AC5 — the summaries of the fuzz and chaos suites, read from the file the runner's tests append to. */
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import {
  CHAOS_VARIABLE,
  FUZZ_VARIABLE,
  SEED_VARIABLE,
  SUMMARY_FILE_VARIABLE,
  summariesOf,
  unprovenOf,
  violationCountOf,
} from "../../src/test/summaries.js";

describe("summaries of the fuzz and chaos suites", () => {
  it("names the variables of the contract with @agboss/core/testing", () => {
    expect([FUZZ_VARIABLE, SEED_VARIABLE, CHAOS_VARIABLE, SUMMARY_FILE_VARIABLE]).toEqual([
      "AGBOSS_FUZZ",
      "AGBOSS_FUZZ_SEED",
      "AGBOSS_CHAOS",
      "AGBOSS_TEST_SUMMARY_FILE",
    ]);
  });

  it("reads each line into its kind, in order, and skips blank lines", () => {
    const text = [
      '{"kind":"fuzz","summary":{"seed":1}}',
      "",
      '{"kind":"chaos","summary":{"seams":2}}',
      '{"kind":"fuzz","summary":{"seed":1}}',
      "   ",
    ].join("\n");

    expect(summariesOf(text)).toEqual({
      fuzz: [{ seed: 1 }, { seed: 1 }],
      chaos: [{ seams: 2 }],
    });
  });

  it("no file means no summary", () => {
    expect(summariesOf(undefined)).toEqual({ fuzz: [], chaos: [] });
    expect(summariesOf("")).toEqual({ fuzz: [], chaos: [] });
  });

  it.each([
    "not json",
    '{"kind":"fuzz"}',
    '{"summary":{}}',
    '{"kind":1,"summary":{}}',
    '{"kind":"fuzz","summary":null}',
    '{"kind":"fuzz","summary":"x"}',
    "[]",
  ])("a line that is no summary (%s) is tests.failed", (line) => {
    expect(() => summariesOf(line)).toThrow(CliError);
    try {
      summariesOf(line);
    } catch (error) {
      expect(error).toMatchObject({ code: "tests.failed" });
    }
  });

  it("counts the violations over every run, and none for a summary without a list", () => {
    expect(
      violationCountOf([{ violations: [{}, {}] }, { violations: [] }, { violations: [{}] }, {}]),
    ).toBe(3);
    expect(violationCountOf([])).toBe(0);
    expect(violationCountOf([{ violations: "x" }])).toBe(0);
  });

  it("a flag no run answered is told, naming the call that answers it", () => {
    const run = [{ violations: [] }];
    const both = { fuzz: true, chaos: true };

    expect(unprovenOf(both, { fuzz: run, chaos: run })).toEqual([]);
    expect(unprovenOf({ fuzz: false, chaos: false }, { fuzz: [], chaos: [] })).toEqual([]);
    expect(unprovenOf(both, { fuzz: [], chaos: run })).toEqual([
      "--fuzz: no test that ran called fuzzWorkflowPaths of @agboss/core/testing, so nothing was verified by it",
    ]);
    expect(unprovenOf(both, { fuzz: run, chaos: [] })).toEqual([
      "--chaos: no test that ran called verifyCrashRecovery of @agboss/core/testing, so nothing was verified by it",
    ]);
  });
});
