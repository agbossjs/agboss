/**
 * #864: the Hub reads a compact baseline by its marker and leaves the other JSON of a scanned folder alone;
 * a file named on the command line must still be one of its inputs.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { baselineTextOf } from "../../src/eval/baseline-compact.js";
import { readHubInputs } from "../../src/hub/read-inputs.js";
import { HubInputKind } from "../../src/hub/hub-inputs.js";
import { baselineOf, caseOf, sectionOf } from "../eval/baseline-fixtures.js";

const project = (): string => {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-hub-baselines-"));
  mkdirSync(join(cwd, "eval-suites", "baselines"), { recursive: true });
  writeFileSync(
    join(cwd, "eval-suites", "baselines", "desk-eval-suite.baseline.json"),
    baselineTextOf(baselineOf({ core: sectionOf([caseOf("a")]) })),
  );
  writeFileSync(join(cwd, "eval-suites", "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
  writeFileSync(join(cwd, "eval-suites", "notes.jsonl"), '{"unrelated":true}\n{"also":1}\n');
  writeFileSync(join(cwd, "eval-suites", "empty.json"), "");
  return cwd;
};

describe("#864: the Hub and baselines", () => {
  it("a folder scan reads the baseline, counts it, and skips the JSON that says nothing this agboss reads", () => {
    const cwd = project();

    const inputs = readHubInputs(cwd, ["eval-suites"]);

    expect(inputs.files).toEqual([
      {
        file: join("eval-suites", "baselines", "desk-eval-suite.baseline.json"),
        kind: HubInputKind.EvalBaseline,
        count: 1,
      },
    ]);
    // a baseline keeps no run and no time: it is no input of the mesh
    expect(inputs.evalRuns).toEqual([]);
  });

  it("a file named on the command line must be an input: unrelated JSON is hub.input-schema", () => {
    const cwd = project();

    expect(() => readHubInputs(cwd, [join("eval-suites", "tsconfig.json")])).toThrow(
      "not a describe --json envelope",
    );
    expect(
      readHubInputs(cwd, [join("eval-suites", "baselines", "desk-eval-suite.baseline.json")]).files,
    ).toHaveLength(1);
  });
});
