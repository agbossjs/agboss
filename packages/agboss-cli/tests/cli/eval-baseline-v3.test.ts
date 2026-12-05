/**
 * #864: the baseline of a suite — timestamp-free, two sections (core, full), written without wiping the one
 * a run did not touch, ratcheted, and what gates a run against it: cohorts and Pareto budgets (exit 5).
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/eval-all/eval-all.application.ts", import.meta.url)
  .pathname;
const RUN = ["eval", "run", "--application", APPLICATION, "--suite", "steady-eval-suite"] as const;
const BASELINE = "eval-suites/baselines/steady-eval-suite.baseline.json";
const project = (): string => mkdtempSync(join(tmpdir(), "agboss-eval-v3-"));

interface Stored {
  sections: {
    core?: {
      cases: { caseId: string; metrics?: { usd: number; tokens: number } }[];
      anchor: Record<string, { usd: number; tokens: number }>;
      surfaces: Record<string, string>;
      pendingRescore?: true;
    };
    full?: {
      cases: {
        caseId: string;
        tier: string;
        cohorts: string[];
        isInvariant?: boolean;
        metrics?: { usd: number; tokens: number };
      }[];
      anchor: Record<string, { usd: number; tokens: number }>;
      surfaces: Record<string, string>;
      pendingRescore?: true;
    };
  };
}

const read = (cwd: string): Stored =>
  JSON.parse(readFileSync(join(cwd, BASELINE), "utf8")) as Stored;
const write = (cwd: string, value: Stored): void => {
  writeFileSync(join(cwd, BASELINE), JSON.stringify(value, null, 2));
};

describe("#864: baseline v3", () => {
  it("--save-baseline writes a timestamp-free file with a full section (every case) and a core section (the core ones)", async () => {
    const cwd = project();

    const call = await agboss([...RUN, "--save-baseline"], cwd);

    expect(call.code).toBe(0);
    const text = readFileSync(join(cwd, BASELINE), "utf8");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/u);
    expect(text).not.toMatch(/startedAt|endedAt/u);
    const stored = read(cwd);
    expect(stored.sections.full?.cases.map((one) => [one.caseId, one.tier])).toEqual([
      ["looks-order-7-up", "core"],
      ["asks-about-order-7", "full"],
    ]);
    expect(stored.sections.core?.cases.map((one) => one.caseId)).toEqual(["looks-order-7-up"]);
    expect(stored.sections.full?.cases[0]).toMatchObject({
      cohorts: ["*", "intent:lookup", "invariant:true"],
      isInvariant: true,
    });
    expect(Object.keys(stored.sections.full?.surfaces ?? {})).toEqual([
      "case:steady-eval-suite/asks-about-order-7",
      "case:steady-eval-suite/looks-order-7-up",
      "suite-policy:steady-eval-suite",
    ]);
  });

  it("--tier core --save-baseline writes the core section and leaves the full one exactly as it was", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);
    const before = read(cwd);

    const call = await agboss([...RUN, "--tier", "core", "--save-baseline"], cwd);

    expect(call.code).toBe(0);
    const after = read(cwd);
    expect(after.sections.full).toEqual(before.sections.full);
    expect(after.sections.core?.cases.map((one) => one.caseId)).toEqual(["looks-order-7-up"]);
  });

  it("a core run is compared with the core section: the full tier's cases are not in it", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);

    const call = await agboss([...RUN, "--tier", "core", "--json"], cwd);

    expect(call.code).toBe(0);
    const result = envelope(call).result as {
      tier: string;
      baseline: { cases: { name: string; comparison: string }[] };
    };
    expect(result.tier).toBe("core");
    expect(result.baseline.cases.map((one) => [one.name, one.comparison])).toEqual([
      ["looks-order-7-up", "unchanged"],
    ]);
  });

  it("a run over a Pareto budget against its baseline is exit 5, eval.pareto-regressed", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);
    const stored = read(cwd);
    // the baseline says it cost a hundredth: the run is far over the suite's budget
    for (const section of [stored.sections.full, stored.sections.core])
      for (const one of section?.cases ?? [])
        if (one.metrics !== undefined)
          one.metrics = {
            ...one.metrics,
            usd: one.metrics.usd / 100,
            tokens: one.metrics.tokens / 100,
          };
    write(cwd, stored);

    const call = await agboss([...RUN, "--json"], cwd);

    expect(call.code).toBe(5);
    expect(envelope(call)).toMatchObject({ error: { code: "eval.pareto-regressed" } });
    expect(call.stderr).toContain("pareto cost: +9900% over the baseline");
  });

  it("a baseline cannot get worse by saving: past the noise floor over the anchor is exit 7, eval.baseline-loosened", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);
    const stored = read(cwd);
    // the anchor and the file say the cases cost a tenth of what a run costs now
    for (const section of [stored.sections.full, stored.sections.core]) {
      for (const one of section?.cases ?? [])
        if (one.metrics !== undefined) one.metrics = { ...one.metrics, usd: one.metrics.usd / 10 };
      for (const [id, metrics] of Object.entries(section?.anchor ?? {}))
        if (section !== undefined) section.anchor[id] = { ...metrics, usd: metrics.usd / 10 };
    }
    write(cwd, stored);

    // without the comparison: the run against this file would be over the Pareto budget first (5)
    const call = await agboss([...RUN, "--no-baseline", "--save-baseline", "--json"], cwd);

    expect(call.code).toBe(7);
    expect(envelope(call)).toMatchObject({ error: { code: "eval.baseline-loosened" } });
    expect(call.stderr).toContain("cost:");
    // nothing was written: the file is what it was
    expect(read(cwd)).toEqual(stored);
  });

  it("noise within the floor is saved, the anchor where it was", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);
    const first = read(cwd);

    const again = await agboss([...RUN, "--save-baseline"], cwd);

    expect(again.code).toBe(0);
    expect(read(cwd).sections.full?.anchor).toEqual(first.sections.full?.anchor);
  });

  it("a project with no signers registry says its surfaces were not checked against approvals", async () => {
    const cwd = project();

    const call = await agboss([...RUN, "--save-baseline", "--json"], cwd);

    expect(envelope(call).warnings).toContainEqual(expect.stringContaining("no signers registry"));
  });

  it("--tier is core or full", async () => {
    const call = await agboss([...RUN, "--tier", "nightly"], project());

    expect(call.code).toBe(2);
    expect(call.stderr).toContain('option --tier needs core or full, got "nightly"');
    expect(existsSync(join(project(), BASELINE))).toBe(false);
  });

  it("eval show reads a baseline as its table; --html needs a run", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);

    const shown = await agboss(["eval", "show", BASELINE], cwd);
    const page = await agboss(["eval", "show", BASELINE, "--html", "x.html"], cwd);

    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("looks-order-7-up");
    expect(page.code).toBe(2);
    expect(page.stderr).toContain("holds none");
  });
});

describe("#864: what a run says of the baseline's surfaces", () => {
  it("a baseline measured against other surfaces is told, naming them, and the run goes on", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);
    const stored = read(cwd);
    for (const section of [stored.sections.full, stored.sections.core])
      if (section !== undefined)
        section.surfaces["case:steady-eval-suite/looks-order-7-up"] = "0".repeat(64);
    write(cwd, stored);

    const call = await agboss([...RUN, "--json"], cwd);

    expect(call.code).toBe(0);
    expect(envelope(call).warnings).toContainEqual(
      expect.stringContaining(
        "[eval.surface-mismatch] the baseline was produced from other surfaces: case:steady-eval-suite/looks-order-7-up (changed)",
      ),
    );
  });

  it("a baseline measured against the surfaces there are says nothing", async () => {
    const cwd = project();
    await agboss([...RUN, "--save-baseline"], cwd);

    const call = await agboss([...RUN, "--json"], cwd);

    expect(envelope(call).warnings).not.toContainEqual(expect.stringContaining("surface-mismatch"));
  });
});
