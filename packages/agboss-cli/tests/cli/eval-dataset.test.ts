/**
 * #888: a suite's `casesFrom` dataset — its records run as cases beside the ones written in the suite, read by the one reader the
 * gate's source digest uses; a dataset that cannot be read as data fails the suite's load.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";
import { copyFolderBesideFixture } from "./eval-dataset-copy.js";

const FIXTURE = new URL("../fixtures/cli/eval-dataset", import.meta.url).pathname;
const project = (): string => mkdtempSync(join(tmpdir(), "agboss-eval-dataset-"));
/** A copy of the fixture beside it (its imports are relative to its depth), removed after the file. */
const copies: string[] = [];
const copyOfFixture = (): string => {
  const copy = copyFolderBesideFixture(FIXTURE, "eval-dataset-copy-");
  cpSync(FIXTURE, copy, { recursive: true });
  copies.push(copy);
  return copy;
};
afterAll(() => {
  for (const copy of copies) rmSync(copy, { recursive: true, force: true });
});
const run = (application = join(FIXTURE, "eval-dataset.application.ts")) =>
  ["eval", "run", "--application", application, "--suite", "data-eval-suite", "--json"] as const;

describe("#888: casesFrom", () => {
  it("the records of the dataset run as cases with the written ones", async () => {
    const call = await agboss(run(), project());
    expect(call.code).toBe(0);
    const result = envelope(call).result as { cases: readonly { name: string }[] };
    expect(result.cases.map((one) => one.name).sort()).toEqual([
      "data-order-7",
      "data-order-7-again",
      "inline-order-7",
    ]);
  });

  it("a dataset that is not JSONL or YAML data fails the load, naming the file and no value", async () => {
    const copy = copyOfFixture();
    writeFileSync(join(copy, "eval-suites", "data.cases.jsonl"), '{"name":"a"}\n{"secret":oops\n');
    const call = await agboss(run(join(copy, "eval-dataset.application.ts")), project());
    expect(call.code).not.toBe(0);
    expect(call.stderr).toContain("data.cases.jsonl");
    expect(call.stderr).toContain("line 2 is not JSON");
    expect(call.stderr).not.toContain("oops");
  });
});

describe("#888: eval extract-cases", () => {
  it("writes the cases written in the source that are data, lists the others, and never overwrites", async () => {
    const copy = copyOfFixture();
    const application = join(copy, "eval-dataset.application.ts");
    const call = await agboss(
      [
        "eval",
        "extract-cases",
        "--application",
        application,
        "--suite",
        "data-eval-suite",
        "--json",
      ],
      project(),
    );
    expect(call.code).toBe(0);
    const result = envelope(call).result as { extracted: string[]; file: string };
    expect(result.extracted).toEqual(["inline-order-7"]);
    expect(readFileSync(result.file, "utf8")).toContain('"name":"inline-order-7"');
    const again = await agboss(
      ["eval", "extract-cases", "--application", application, "--suite", "data-eval-suite"],
      project(),
    );
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("not overwritten");
  });
});
