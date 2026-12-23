import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  recordTestSummary,
  TEST_SUMMARY_FILE_ENV_VARIABLE,
} from "../../src/testing/test-summary.js";

/** #1625: a fuzz or chaos run tells `agboss test --json` what it found through one file of JSON lines. */

const fileIn = (): string => join(mkdtempSync(join(tmpdir(), "agboss-summary-")), "summary.jsonl");

describe("recordTestSummary", () => {
  it("names the file in AGBOSS_TEST_SUMMARY_FILE", () => {
    expect(TEST_SUMMARY_FILE_ENV_VARIABLE).toBe("AGBOSS_TEST_SUMMARY_FILE");
  });

  it("appends one JSON line per run, in order", () => {
    const file = fileIn();
    const env = { [TEST_SUMMARY_FILE_ENV_VARIABLE]: file };

    recordTestSummary("fuzz", { seed: 1 }, env);
    recordTestSummary("chaos", { seams: 2 }, env);

    expect(
      readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      { kind: "fuzz", summary: { seed: 1 } },
      { kind: "chaos", summary: { seams: 2 } },
    ]);
  });

  it("writes nothing when no file is named, or the name is empty", () => {
    const file = fileIn();

    recordTestSummary("fuzz", { seed: 1 }, {});
    recordTestSummary("fuzz", { seed: 1 }, { [TEST_SUMMARY_FILE_ENV_VARIABLE]: "" });

    expect(existsSync(file)).toBe(false);
  });

  it("reads process.env when no environment is given", () => {
    const file = fileIn();
    process.env[TEST_SUMMARY_FILE_ENV_VARIABLE] = file;
    try {
      recordTestSummary("chaos", { seams: 0 });
    } finally {
      delete process.env[TEST_SUMMARY_FILE_ENV_VARIABLE];
    }

    expect(readFileSync(file, "utf8")).toBe('{"kind":"chaos","summary":{"seams":0}}\n');
  });

  it("fails when the named file cannot be written, never silently", () => {
    const env = { [TEST_SUMMARY_FILE_ENV_VARIABLE]: join(fileIn(), "no-such-folder", "x.jsonl") };

    expect(() => {
      recordTestSummary("fuzz", {}, env);
    }).toThrow(/ENOENT/u);
  });
});
