/**
 * #871: `agboss eval rescore-baseline` — what it refuses before it loads anything: no run artifact, one it cannot read, one
 * of another schema; and that it is registered with its options. The judges' verdicts and the refusals that need a baseline
 * are pinned by tests/eval/rescore-scope.test.ts and the core's tests/eval/eval-run.test.ts.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/score-traces/score.application.ts", import.meta.url)
  .pathname;

describe("agboss eval rescore-baseline", () => {
  it("needs the run artifact the judges' inputs are kept in: exit 2", async () => {
    const call = await agboss(
      ["eval", "rescore-baseline", "--application", APPLICATION, "--json"],
      process.cwd(),
    );

    expect(call.code).toBe(2);
    expect(envelope(call)).toMatchObject({ error: { code: "usage.option-missing" } });
    expect(call.stdout + call.stderr).toContain("--from-run");
  });

  it("refuses a run artifact that is not there or not one, exit 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-rescore-"));
    writeFileSync(join(dir, "bad.json"), '{"kind":"other"}');
    const run = (file: string) =>
      agboss(
        ["eval", "rescore-baseline", "--from-run", file, "--application", APPLICATION, "--json"],
        dir,
      );

    expect((await run("missing.json")).code).toBe(2);
    expect(envelope(await run("missing.json"))).toMatchObject({
      error: { code: "eval.run-not-found" },
    });
    expect(envelope(await run("bad.json"))).toMatchObject({ error: { code: "eval.run-invalid" } });
  });

  it("is registered with its options, and --from-cache alone is not enough", async () => {
    const help = await agboss(["eval", "rescore-baseline", "--help"], process.cwd());
    const alone = await agboss(
      [
        "eval",
        "rescore-baseline",
        "--from-cache",
        ".agboss/eval-cache",
        "--application",
        APPLICATION,
      ],
      process.cwd(),
    );

    expect(help.code).toBe(0);
    for (const option of [
      "--from-run",
      "--from-cache",
      "--fill-missing",
      "--save-baseline",
      "--max-spend",
      "--max-tokens",
    ])
      expect(help.stdout).toContain(option);
    expect(alone.code).toBe(2);
  });
});
