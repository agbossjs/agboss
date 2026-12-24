/** #1625 AC5 — the summaries of the fuzz and chaos suites, read from the file the runner's tests append to. */
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import {
  CHAOS_VARIABLE,
  FUZZ_VARIABLE,
  SEED_VARIABLE,
  SUMMARY_FILE_VARIABLE,
  summariesOf,
  missingOf,
  provedNamesOf,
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

  it("the workflows the runs name, by proof; a run that names none adds none", () => {
    expect(
      provedNamesOf({
        fuzz: [{ workflows: ["a-workflow", "b-workflow"] }, { workflows: ["c-workflow", 1] }],
        chaos: [{ seams: 1 }, { workflows: 2 }],
      }),
    ).toEqual({ fuzz: ["a-workflow", "b-workflow", "c-workflow"], chaos: [] });
  });

  it("a recovery run that met no seam answers for no workflow, though its suite allows it", () => {
    const empty = { workflows: ["pay-workflow"], seams: 0, violations: [], nothingToVerify: true };
    const held = { workflows: ["order-workflow"], seams: 1, violations: [] };

    expect(provedNamesOf({ fuzz: [], chaos: [empty, held] }).chaos).toEqual(["order-workflow"]);
  });

  it("a proof asked for is missing when the summaries hold no run of it", () => {
    const run = [{ violations: [] }];
    const both = { fuzz: true, chaos: true };

    expect(missingOf(both, { fuzz: run, chaos: run })).toEqual({ fuzz: false, chaos: false });
    expect(missingOf({ fuzz: false, chaos: false }, { fuzz: [], chaos: [] })).toEqual({
      fuzz: false,
      chaos: false,
    });
    expect(missingOf(both, { fuzz: [], chaos: run })).toEqual({ fuzz: true, chaos: false });
    expect(missingOf(both, { fuzz: run, chaos: [] })).toEqual({ fuzz: false, chaos: true });
  });
});
