/** #1589: the node each suite's target names, read from the text of a tree without running any of it. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { baseSuiteNodesOf } from "../../src/eval/base-suite-nodes.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const AGENT = `@Agent({ name: "refund-agent", description: "d" })
export class RefundAgent {}
@Router({ name: "triage-router", description: "d" })
export class TriageRouter {}
`;
const SUITES = `@EvalSuite({ name: "refunds", target: RefundAgent, cases: [] })
export class RefundsSuite {}
@EvalSuite({ name: "triage", target: TriageRouter as typeof TriageRouter, cases: [] })
export class TriageSuite {}
@EvalSuite({ name: "flow", start: SomeStart, cases: [] })
export class FlowSuite {}
@EvalSuite({ name: "dynamic", target: pick(), cases: [] })
export class DynamicSuite {}
`;

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "agboss-base-nodes-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
};

describe("the nodes the suites target, read as text", () => {
  it("maps a suite's policy to the name its target class is declared with: an agent or a router, in another file; not a workflow suite or a target that is no class name", () => {
    const dir = repo({ "src/agents.ts": AGENT, "eval-suites/s.eval-suite.ts": SUITES });
    const found = baseSuiteNodesOf({ cwd: dir, root: dir, ref: undefined, rootFromTop: "" });
    expect([...found]).toEqual([
      ["suite-policy:refunds", ["refund-agent"]],
      ["suite-policy:triage", ["triage-router"]],
    ]);
  });

  it("reads the tree at the ref, not the working tree: a branch that re-points the target is not believed", () => {
    const dir = repo({ "src/agents.ts": AGENT, "eval-suites/s.eval-suite.ts": SUITES });
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    writeFileSync(
      join(dir, "eval-suites/s.eval-suite.ts"),
      SUITES.replace("target: RefundAgent", "target: TriageRouter"),
    );
    const base = baseSuiteNodesOf({ cwd: dir, root: dir, ref: "main", rootFromTop: "" });
    expect(base.get("suite-policy:refunds")).toEqual(["refund-agent"]);
    const head = baseSuiteNodesOf({ cwd: dir, root: dir, ref: undefined, rootFromTop: "" });
    expect(head.get("suite-policy:refunds")).toEqual(["triage-router"]);
  });

  it("a project in a folder of the repository reads that folder only; files of node_modules, dist and a ref that is none have no nodes", () => {
    const dir = repo({
      "app/src/agents.ts": AGENT,
      "app/eval-suites/s.eval-suite.ts": SUITES,
      "app/node_modules/x/a.ts": AGENT.replace("refund-agent", "evil-agent"),
      "other/agents.ts": AGENT.replace("refund-agent", "other-agent"),
    });
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-f", ".");
    git(dir, "commit", "-q", "-m", "base");
    const inApp = baseSuiteNodesOf({
      cwd: dir,
      root: join(dir, "app"),
      ref: "main",
      rootFromTop: "app",
    });
    expect(inApp.get("suite-policy:refunds")).toEqual(["refund-agent"]);
    const disk = baseSuiteNodesOf({
      cwd: dir,
      root: join(dir, "app"),
      ref: undefined,
      rootFromTop: "",
    });
    expect(disk.get("suite-policy:refunds")).toEqual(["refund-agent"]);
    expect(
      baseSuiteNodesOf({ cwd: dir, root: dir, ref: "no-such-ref", rootFromTop: "" }).size,
    ).toBe(0);
  });

  it("a class name two files declare alike is not resolved: a scope that names nodes then fails closed", () => {
    const dir = repo({
      "a.ts": AGENT,
      "b.ts": AGENT.split("@Router")[0]?.replace("refund-agent", "other-agent") ?? "",
      "s.ts": SUITES,
    });
    const found = baseSuiteNodesOf({ cwd: dir, root: dir, ref: undefined, rootFromTop: "" });
    expect(found.has("suite-policy:refunds")).toBe(false);
    expect(found.get("suite-policy:triage")).toEqual(["triage-router"]);
  });
});
