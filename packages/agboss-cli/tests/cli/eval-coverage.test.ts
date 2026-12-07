/**
 * #867: `agboss eval coverage` on a project that imports the framework by its package name. Each test works on a copy
 * of the fixture project: it runs the suites, and asks what an approved case ran live and checked.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvalCoverageReport } from "../../src/eval/node-coverage/model.js";
import { agboss, envelope } from "./agboss.js";

const SOURCE = new URL("../fixtures/cli/affected", import.meta.url).pathname;
const FRAMEWORK_FIXTURES = new URL("../../../agboss/tests/flow/fixtures/", import.meta.url)
  .pathname;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Project {
  readonly root: string;
  readonly eval: (...args: string[]) => ReturnType<typeof agboss>;
}

function project(): Project {
  const root = mkdtempSync(join(tmpdir(), "agboss-coverage-"));
  roots.push(root);
  cpSync(SOURCE, root, { recursive: true });
  const app = join(root, "desk.application.ts");
  writeFileSync(
    app,
    readFileSync(app, "utf8").replaceAll(
      "../../../../../agboss/tests/flow/fixtures/",
      FRAMEWORK_FIXTURES,
    ),
  );
  return {
    root,
    eval: (...args) => agboss(["eval", ...args, "--application", app], root, {}, args[0] === "run"),
  };
}

const reportOf = (call: Awaited<ReturnType<typeof agboss>>): EvalCoverageReport =>
  envelope(call).result as EvalCoverageReport;

const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;

describe("agboss eval coverage", () => {
  it("before the project's first baseline an unsigned case counts: the node a run checked is verified, with the notice", async () => {
    const one = project();
    const run = await one.eval("run", "--all", "--report", "runs", "--trigger", "local");
    expect(run.code).toBe(0);
    expect(existsSync(join(one.root, "runs", "steady-eval-suite.run.json"))).toBe(true);

    const call = await one.eval(
      "coverage",
      "--reports",
      "runs/*.run.json",
      "--no-blind-nodes",
      "--json",
    );
    expect(call.code).toBe(0);
    const report = reportOf(call);
    expect(report.kind).toBe("agboss.eval-coverage");
    expect(report.nodes.map((node) => [node.node, node.state, node.isBlind])).toEqual([
      ["lookup-agent", "verified", false],
    ]);
    const [node] = report.nodes;
    expect(node?.declared.unsigned).toBe(3);
    expect(node?.live.visits).toBeGreaterThan(0);
    expect(node?.assertions.trajectory).toBeGreaterThan(0);
    expect(node?.health.usd).toBeGreaterThan(0);
    expect(report.notes.some((note) => note.includes("unsigned cases count"))).toBe(true);
    expect(report.suites.map((suite) => [suite.suite, suite.evidence?.source])).toEqual([
      ["second-eval-suite", "run-artifact"],
      ["steady-eval-suite", "run-artifact"],
    ]);
  });

  it("a baseline keeps the per-node figures, and once one exists an unsigned case is no coverage: --no-blind-nodes exits 7", async () => {
    const one = project();
    const saved = await one.eval("run", "--all", "--save-baseline", "--trigger", "local");
    expect(saved.code).toBe(0);
    const file = JSON.parse(
      readFileSync(join(one.root, "eval-suites/baselines/steady-eval-suite.baseline.json"), "utf8"),
    ) as { sections: { full: { cases: { nodes?: Record<string, { visits: number }> }[] } } };
    expect(file.sections.full.cases[0]?.nodes?.["lookup-agent"]?.visits).toBeGreaterThan(0);

    const plain = await one.eval("coverage", "--json");
    expect(plain.code).toBe(0);
    const report = reportOf(plain);
    expect(report.nodes[0]).toMatchObject({
      node: "lookup-agent",
      state: "undeclared",
      isBlind: true,
    });
    expect(report.nodes[0]?.declared).toMatchObject({ approved: 0, draft: 3 });
    expect(report.suites.every((suite) => suite.evidence?.source === "baseline")).toBe(true);

    const gated = await one.eval("coverage", "--no-blind-nodes", "--json");
    expect(gated.code).toBe(7);
    const failed = envelope(gated) as {
      error?: { code: string; exitCode: number; details?: { nodes: unknown[] } };
    };
    expect(failed.error).toMatchObject({
      code: "eval.blind-nodes",
      exitCode: 7,
      details: { nodes: [{ node: "lookup-agent", state: "undeclared" }] },
    });
    expect(gated.stderr).toContain("1 of 1 nodes have no approved live semantic coverage");
    expect(reportOf(gated).summary.blind).toBe(1);
  });

  it("compares the run artifacts with the baselines and writes the HTML page", async () => {
    const one = project();
    await one.eval("run", "--all", "--save-baseline", "--report", "runs", "--trigger", "local");
    const call = await one.eval(
      "coverage",
      "--reports",
      "runs/*.run.json",
      "--html",
      "coverage.html",
      "--json",
    );
    expect(call.code).toBe(0);
    const [node] = reportOf(call).nodes;
    expect(node?.delta).not.toBeNull();
    const page = readFileSync(join(one.root, "coverage.html"), "utf8");
    expect(page).toContain("<h1>Node-by-node coverage</h1>");
    expect(page).toContain("lookup-agent");
    expect(page).toContain("Content-Security-Policy");
  });

  it("selects by suite, by workflow or all, and refuses what it cannot find", async () => {
    const one = project();
    const bySuite = await one.eval("coverage", "--suite", "steady-eval-suite", "--json");
    expect(reportOf(bySuite).suites.map((suite) => suite.suite)).toEqual(["steady-eval-suite"]);
    const byWorkflow = await one.eval("coverage", "--workflow", "lookup-workflow", "--json");
    expect(reportOf(byWorkflow).suites).toHaveLength(2);

    const unknownSuite = await one.eval("coverage", "--suite", "nothing-eval-suite");
    expect(unknownSuite.code).toBe(2);
    expect(unknownSuite.stderr).toContain('no eval suite named "nothing-eval-suite"');
    const unknownWorkflow = await one.eval("coverage", "--workflow", "nothing-workflow");
    expect(unknownWorkflow.code).toBe(2);
    const both = await one.eval("coverage", "--suite", "steady-eval-suite", "--all");
    expect(both.code).toBe(2);
    expect(both.stderr).toContain("--suite, --workflow and --all are exclusive");
  });

  it("refuses a glob that leaves the working directory, no match, and two runs of one suite", async () => {
    const one = project();
    await one.eval("run", "--all", "--report", "runs", "--trigger", "local");
    cpSync(
      join(one.root, "runs", "steady-eval-suite.run.json"),
      join(one.root, "runs", "again.run.json"),
    );
    const outside = await one.eval("coverage", "--reports", "../*.json");
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain("needs a glob inside the working directory");
    const absolute = await one.eval("coverage", "--reports", join(one.root, "runs/*.run.json"));
    expect(absolute.code).toBe(2);
    const none = await one.eval("coverage", "--reports", "nowhere/*.json");
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("no run artifact matches nowhere/*.json");
    const twice = await one.eval("coverage", "--reports", "runs/*.run.json");
    expect(twice.code).toBe(2);
    expect(twice.stderr).toContain("are both runs of steady-eval-suite");
  });

  it("refuses a file that is not a run artifact", async () => {
    const one = project();
    writeFileSync(join(one.root, "junk.json"), "{ not json");
    const call = await one.eval("coverage", "--reports", "junk.json");
    expect(call.code).toBe(2);
    expect(call.stderr).toContain("not JSON");
    writeFileSync(join(one.root, "other.json"), JSON.stringify({ kind: "something-else" }));
    expect((await one.eval("coverage", "--reports", "other.json")).code).toBe(2);
  });
});

const signersApp = new URL("../fixtures/cli/signers/signers.application.ts", import.meta.url)
  .pathname;

describe("gate check with eval.noBlindNodes", () => {
  const codesOf = (call: Awaited<ReturnType<typeof agboss>>): string[] =>
    ((envelope(call).result as { problems?: { code: string }[] } | undefined)?.problems ?? []).map(
      (one) => one.code,
    );

  it("is off unless the policy turns it on; on, a blind node is [eval.blind-nodes], exit 7", async () => {
    const one = project();
    const run = await one.eval("run", "--all", "--save-baseline", "--trigger", "local");
    expect(run.code).toBe(0);
    const check = (): ReturnType<typeof agboss> =>
      agboss(
        [
          "gate",
          "check",
          "pull-request",
          "--application",
          join(one.root, "desk.application.ts"),
          "--json",
        ],
        one.root,
        {},
      );
    const off = await check();
    expect(codesOf(off)).not.toContain("eval.blind-nodes");
    expect((envelope(off).result as { checks: string[] }).checks).not.toContain("coverage");

    const policy = readFileSync(join(one.root, "gates.yaml"), "utf8");
    writeFileSync(join(one.root, "gates.yaml"), `${policy}eval:\n  noBlindNodes: true\n`);
    const on = await check();
    expect(on.code).toBe(7);
    expect(codesOf(on)).toContain("eval.blind-nodes");
    expect((envelope(on).result as { checks: string[] }).checks).toContain("coverage");

    // a trigger's own line wins over the project's
    writeFileSync(
      join(one.root, "gates.yaml"),
      `${policy}eval:\n  noBlindNodes: true\ngates:\n  pull-request:\n    eval:\n      noBlindNodes: false\n`,
    );
    expect((envelope(await check()).result as { checks: string[] }).checks).not.toContain(
      "coverage",
    );
  });
});

describe("agboss eval coverage of a suite of one node", () => {
  it("a suite of one node declares its target; with no run or baseline the node is declared and not run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-coverage-node-"));
    roots.push(dir);
    writeFileSync(join(dir, "tsconfig.json"), "{}"); // the source digest reads a project's code with its options
    const call = await agboss(
      ["eval", "coverage", "--application", signersApp, "--project", dir, "--json"],
      dir,
    );
    expect(call.code).toBe(0);
    const report = reportOf(call);
    expect(report.nodes.map((node) => [node.node, node.state, node.suites])).toEqual([
      ["lookup-agent", "not-run", ["lookup-agent-eval-suite"]],
    ]);
    expect(report.suites[0]).toMatchObject({
      suite: "lookup-agent-eval-suite",
      kind: "node",
      target: "lookup-agent",
      evidence: null,
    });
    expect(report.notes).toContain(
      "lookup-agent-eval-suite: no run artifact or baseline: its nodes show no visit",
    );
    const gated = await agboss(
      ["eval", "coverage", "--no-blind-nodes", "--application", signersApp, "--project", dir],
      dir,
    );
    expect(gated.code).toBe(7);
  });
});

const intentApp = (version: "v1" | "v2"): string =>
  new URL(`../fixtures/cli/intent/${version}/intent.application.ts`, import.meta.url).pathname;

describe.skipIf(!hasOpenSsh)("agboss eval coverage with signed approvals", () => {
  it("a signed case covers its node after the first baseline; the same suite rewritten is stale and covers nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-coverage-signed-"));
    const keys = mkdtempSync(join(tmpdir(), "agboss-coverage-keys-"));
    roots.push(dir, keys);
    writeFileSync(join(dir, "tsconfig.json"), "{}"); // the source digest reads a project's code with its options
    writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
    const key = join(keys, "alice");
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", key, "-C", "alice"], {
      stdio: "pipe",
    });
    const call = (version: "v1" | "v2", ...argv: string[]) =>
      agboss(
        [...argv, "--application", intentApp(version), "--project", dir],
        dir,
        {},
        argv[1] === "run",
      );
    expect((await agboss(["signers", "init", "--key", key, "--id", "alice"], dir)).code).toBe(0);
    const approved = await call("v1", "eval", "approve", "--key", key, "--reason", "first");
    expect(approved.code).toBe(0);
    const ran = await call("v1", "eval", "run", "--save-baseline", "--trigger", "local");
    expect(ran.code).toBe(0);

    const covered = reportOf(await call("v1", "eval", "coverage", "--json"));
    expect(covered.nodes.map((node) => [node.state, node.isBlind])).toEqual([["verified", false]]);
    expect(covered.nodes[0]?.declared).toMatchObject({
      approved: 2,
      unsigned: 0,
      draft: 0,
      stale: 0,
    });
    expect((await call("v1", "eval", "coverage", "--no-blind-nodes")).code).toBe(0);

    // v2 rewrites what both cases expect: their surfaces moved, their approvals are stale
    const stale = reportOf(await call("v2", "eval", "coverage", "--json"));
    expect(stale.nodes.map((node) => [node.state, node.isBlind])).toEqual([["undeclared", true]]);
    expect(stale.nodes[0]?.declared).toMatchObject({ approved: 0, stale: 2 });
    expect((await call("v2", "eval", "coverage", "--no-blind-nodes")).code).toBe(7);
  });
});
