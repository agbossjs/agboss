/**
 * #1031: `agboss eval diff` compares two saved runs or baselines of one suite at the workflow's boundary (exit 5 on a
 * regression), and with the two builds' snapshots says which resting points the candidate can continue (#1465).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { figuresOf } from "../../src/eval/diff-cli.js";
import { readBaselineOrRun } from "../../src/eval/baseline-read.js";
import { baselineOf, caseOf, metricsOf, sectionOf } from "../eval/baseline-fixtures.js";
import { agboss, envelope, fixture } from "./agboss.js";

const COMPATIBLE = fixture("../federation/fixtures/compatible-billing.workflow.ts");
const CHANGED = fixture("../federation/fixtures/changed-billing.workflow.ts");

const dir = mkdtempSync(join(tmpdir(), "agboss-eval-diff-"));
const write = (name: string, value: unknown): string => {
  const file = join(dir, name);
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
};
const baseline = (cases: ReturnType<typeof caseOf>[]) =>
  baselineOf({ full: sectionOf(cases.map((one) => ({ ...one, tier: EvalTier.Full }))) });

interface Diff {
  base: { cases: number; usd: number; latencyP50Ms: number | null; latencyP95Ms: number | null };
  candidate: { usd: number; retryRate: number };
  comparison: { regressed: string[]; cases: { name: string; comparison: string }[] };
  compatibility?: {
    gate: string;
    points: { workflow: string; node: string; isContinuable: boolean; resting?: number }[];
  };
}

describe("eval diff: the boundary", () => {
  const before = write("before.json", baseline([caseOf("a"), caseOf("b")]));

  it("an unchanged candidate is no regression; its figures are summed over the runs", async () => {
    const same = write("same.json", baseline([caseOf("a"), caseOf("b")]));
    const call = await agboss(["eval", "diff", before, same, "--json"], dir);
    expect(call.code).toBe(0);
    const result = envelope(call).result as Diff;
    expect(result.comparison.regressed).toEqual([]);
    expect(result.base).toMatchObject({ cases: 2, usd: 4, latencyP50Ms: 1000, latencyP95Ms: 1000 });
  });

  it("a case that lost pass^k is exit 5 (eval.regressed), a new and a removed case are named", async () => {
    const worse = write(
      "worse.json",
      baseline([caseOf("a", { passHatK: false, failed: 1, passed: 1 }), caseOf("c")]),
    );
    const call = await agboss(["eval", "diff", before, worse, "--json"], dir);
    expect(call.code).toBe(5);
    expect(envelope(call).error).toMatchObject({ code: "eval.regressed" });
    const result = envelope(call).result as Diff;
    expect(result.comparison.regressed).toEqual(["a"]);
    expect(result.comparison.cases.map((one) => [one.name, one.comparison])).toEqual([
      ["a", "regressed"],
      ["c", "new"],
      ["b", "removed"],
    ]);
  });

  it("the whole's cost, p95 latency and retry rate come from the cases' means", () => {
    const read = readBaselineOrRun(
      { io: { cwd: dir } } as Parameters<typeof readBaselineOrRun>[0],
      write(
        "figs.json",
        baseline([
          caseOf("a", { metrics: metricsOf({ usd: 1, latencyMs: 100, retryRate: 0 }) }),
          caseOf("b", { metrics: metricsOf({ usd: 3, latencyMs: 900, retryRate: 0.5 }) }),
        ]),
      ),
      EvalTier.Full,
    );
    expect(figuresOf(read.report)).toMatchObject({
      usd: 8,
      latencyP50Ms: 100,
      latencyP95Ms: 900,
      retryRate: 0.25,
    });
  });

  it("two suites, a missing file, a missing argument are usage errors", async () => {
    const other = write("other.json", { ...baseline([caseOf("a")]), suite: "other-eval-suite" });
    expect((await agboss(["eval", "diff", before, other], dir)).code).toBe(2);
    expect((await agboss(["eval", "diff", before, join(dir, "no.json")], dir)).code).toBe(2);
    expect((await agboss(["eval", "diff", before], dir)).code).toBe(2);
  });
});

describe("eval diff: the resting points of the base build", () => {
  it("names the point the candidate cannot continue and the ones it can, with the counts of an export", async () => {
    const describedOf = async (application: string): Promise<string> => {
      const call = await agboss(["describe", "--application", application, "--json"], dir);
      expect(call.code).toBe(0);
      return call.stdout;
    };
    const base = write("base-snapshot.json", await describedOf(COMPATIBLE));
    const candidate = write("candidate-snapshot.json", await describedOf(CHANGED));
    const same = write("same-snapshot.json", await describedOf(COMPATIBLE));
    const runs = write("runs.json", baseline([caseOf("a")]));
    const args = ["eval", "diff", runs, runs, "--json"];

    const unchanged = await agboss(
      [...args, "--base-snapshot", base, "--candidate-snapshot", same],
      dir,
    );
    expect(unchanged.code).toBe(0);
    expect(
      (envelope(unchanged).result as Diff).compatibility?.points.every((one) => one.isContinuable),
    ).toBe(true);

    const changed = await agboss(
      [...args, "--base-snapshot", base, "--candidate-snapshot", candidate],
      dir,
    );
    expect(changed.code).toBe(0);
    const stuck = (envelope(changed).result as Diff).compatibility?.points.filter(
      (one) => !one.isContinuable,
    );
    expect(stuck?.length).toBeGreaterThan(0);
    expect(stuck?.map((one) => one.node)).toContain("billing-desk-agent");
    expect(changed.stdout).toContain("resume.");
    expect((envelope(changed).result as Diff).compatibility?.gate).toBe(
      "agboss check --against <snapshot>",
    );

    // one snapshot flag alone, or a file that is no snapshot, is a usage error
    const alone = await agboss([...args, "--base-snapshot", base], dir);
    expect([alone.code, envelope(alone).error]).toEqual([
      2,
      expect.objectContaining({ code: "usage.option-value" }),
    ]);
    expect(
      (await agboss([...args, "--base-snapshot", runs, "--candidate-snapshot", candidate], dir))
        .code,
    ).toBe(2);
  }, 120_000);
});
