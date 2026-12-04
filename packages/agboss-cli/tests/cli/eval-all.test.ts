/**
 * #864: `agboss eval run --all` — every suite of the application, its app built once, each suite
 * against its own baseline (`eval-suites/baselines/<suite>.baseline.json`), `--concurrency` cases at once.
 */
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/eval-all/eval-all.application.ts", import.meta.url)
  .pathname;
const ALL = ["eval", "run", "--application", APPLICATION, "--all"] as const;
const project = (): string => mkdtempSync(join(tmpdir(), "agboss-eval-all-"));

describe("#864: eval run --all", () => {
  it("runs every suite, one table each, and the totals", async () => {
    const call = await agboss([...ALL, "--json"], project());

    expect(call.code).toBe(0);
    const result = envelope(call).result as { suites: readonly { suite: string }[] };
    expect(result.suites.map((one) => one.suite)).toEqual([
      "second-eval-suite",
      "steady-eval-suite",
    ]);
    expect(call.stderr).toContain("second-eval-suite · lookup-workflow");
    expect(call.stderr).toContain("steady-eval-suite · lookup-workflow");
    expect(call.stderr).toContain("2 suites · spent $");
  });

  it("--concurrency 2 gives the same verdicts", async () => {
    const one = envelope(await agboss([...ALL, "--json"], project())).result as {
      suites: { suite: string; cases: { name: string; passHatK: boolean }[] }[];
    };
    const two = envelope(await agboss([...ALL, "--concurrency", "2", "--json"], project()))
      .result as typeof one;

    const verdicts = (found: typeof one) =>
      found.suites.map((suite) => [suite.suite, suite.cases.map((c) => [c.name, c.passHatK])]);
    expect(verdicts(two)).toEqual(verdicts(one));
  });

  it("--report and --html name folders: one file per suite", async () => {
    const cwd = project();
    const call = await agboss([...ALL, "--report", "out", "--html", "pages"], cwd);

    expect(call.code).toBe(0);
    for (const file of [
      "out/second-eval-suite.run.json",
      "out/steady-eval-suite.run.json",
      "pages/second-eval-suite.html",
      "pages/steady-eval-suite.html",
    ])
      expect(existsSync(join(cwd, file))).toBe(true);
  });

  it("--save-baseline saves every suite in the baseline folder; the next run is gated against them", async () => {
    const cwd = project();
    const saved = await agboss([...ALL, "--save-baseline"], cwd);
    const again = await agboss([...ALL, "--json"], cwd);

    expect(saved.code).toBe(0);
    expect(existsSync(join(cwd, "eval-suites/baselines/steady-eval-suite.baseline.json"))).toBe(
      true,
    );
    expect(existsSync(join(cwd, "eval-suites/baselines/second-eval-suite.baseline.json"))).toBe(
      true,
    );
    expect(again.code).toBe(0);
    const result = envelope(again).result as { suites: { baseline?: { regressed: string[] } }[] };
    expect(result.suites.map((one) => one.baseline?.regressed)).toEqual([[], []]);
  });

  it("a regression in any suite is exit 5 and names the suite", async () => {
    const cwd = project();
    await agboss([...ALL, "--save-baseline"], cwd);

    // every model call fails: each case that passed on the baselines regresses
    const call = await agboss(
      [...ALL, "--chaos", "1", "--chaos-seed", "7", "--chaos-failures", "rate-limited", "--json"],
      cwd,
    );

    expect(call.code).toBe(5);
    const message = (envelope(call) as { error: { message: string } }).error.message;
    expect(message).toContain("second-eval-suite.baseline.json: also-order-7");
    expect(message).toContain(
      "steady-eval-suite.baseline.json: looks-order-7-up, asks-about-order-7",
    );
  });

  it("--max-spend is one limit for every suite: reached, the suites left run nothing (exit 8) and nothing is saved", async () => {
    const cwd = project();
    const call = await agboss([...ALL, "--max-spend", "0", "--save-baseline", "--json"], cwd);

    expect(call.code).toBe(8);
    expect(envelope(call)).toMatchObject({ error: { code: "eval.budget-exceeded" } });
    expect(existsSync(join(cwd, "eval-suites"))).toBe(false);
  });

  it("--suite, --baseline <file> and --save-baseline <file> do not go with --all: usage errors", async () => {
    const cwd = project();
    const suite = await agboss([...ALL, "--suite", "steady-eval-suite"], cwd);
    const baseline = await agboss([...ALL, "--baseline", "b.json"], cwd);
    const save = await agboss([...ALL, "--save-baseline", "b.json"], cwd);

    for (const call of [suite, baseline, save]) expect(call.code).toBe(2);
    expect(suite.stderr).toContain("--all cannot be given with --suite");
    expect(baseline.stderr).toContain("option --baseline names one suite's file");
    expect(save.stderr).toContain("option --save-baseline names one suite's file");
  });

  it("--concurrency is a whole number from 1, and does not go with --chaos", async () => {
    const cwd = project();
    const bad = await agboss([...ALL, "--concurrency", "0"], cwd);
    const chaos = await agboss(
      [...ALL, "--concurrency", "2", "--chaos", "0.5", "--chaos-seed", "1"],
      cwd,
    );

    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('option --concurrency needs a whole number from 1, got "0"');
    expect(chaos.code).toBe(2);
    expect(chaos.stderr).toContain("option --chaos needs --concurrency 1");
  });
});
