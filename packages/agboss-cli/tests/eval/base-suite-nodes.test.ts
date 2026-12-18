/** #1589: the node each suite's target names, read from the text of a tree without running any of it. */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { baseNodesForGate, baseSuiteNodesOf } from "../../src/eval/base-suite-nodes.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const AGENT = `@Agent({ name: "refund-agent", description: "d" })
export class RefundAgent {}
@Router({ name: "triage-router", description: "d" })
export class TriageRouter {}
export class Plain {}
@Plain
export class OnlyNamed {}
@ns.Agent({ name: "namespaced-agent" })
export class Namespaced {}
@Agent(config)
export class Configured {}
@Agent({ description: "no name" })
export class Nameless {}
@Agent({ name: "anonymous-agent" })
export default class {}
`;
const SUITES = `@EvalSuite({ name: "refunds", target: RefundAgent, cases: [] })
export class RefundsSuite {}
@EvalSuite({ name: "triage", target: TriageRouter as typeof TriageRouter, cases: [] })
export class TriageSuite {}
@EvalSuite({ name: "flow", start: SomeStart, cases: [] })
export class FlowSuite {}
@EvalSuite({ name: "dynamic", target: pick(), cases: [] })
export class DynamicSuite {}
@EvalSuite({ name: "literal", target: "RefundAgent", cases: [] })
export class LiteralSuite {}
@EvalSuite({ name: "plain", target: Plain, cases: [] })
export class PlainSuite {}
@EvalSuite({ name: "named", target: OnlyNamed, cases: [] })
export class NamedSuite {}
@EvalSuite({ name: "namespaced", target: Namespaced, cases: [] })
export class NamespacedSuite {}
@EvalSuite({ name: "configured", target: Configured, cases: [] })
export class ConfiguredSuite {}
@EvalSuite({ name: "nameless", target: Nameless, cases: [] })
export class NamelessSuite {}
@EvalSuite({ target: RefundAgent, cases: [] })
export class NoNameSuite {}
@EvalSuite(config)
export class ConfiguredSuiteToo {}
@Other({ name: "other-suite", target: RefundAgent })
export class OtherDecorated {}
@Other({ name: "other-node" })
export class OtherNode {}
@EvalSuite({ name: "on-other", target: OtherNode, cases: [] })
export class OnOtherSuite {}
@EvalSuite({ name: "meta", target: RefundsSuite, cases: [] })
export class MetaSuite {}
`;
const DECOY =
  AGENT.split("export class TriageRouter")[0]?.replace("refund-agent", "evil-agent") ?? "";
const EXPECTED = [
  ["suite-policy:refunds", ["refund-agent"]],
  ["suite-policy:triage", ["triage-router"]],
];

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
const commit = (dir: string): void => {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-f", ".");
  git(dir, "commit", "-q", "-m", "base");
};
const disk = (root: string) => baseSuiteNodesOf({ root, cwd: root });
const gitOf = (cwd: string, folder = "", ref = "main") =>
  baseSuiteNodesOf({ root: join(cwd, folder), cwd, ref });

describe("the nodes the suites target, read as text", () => {
  it("maps a suite's policy to the name its target class is declared with: an agent or a router, in another file; nothing else", () => {
    const dir = repo({ "src/agents.ts": AGENT, "eval-suites/s.eval-suite.ts": SUITES });
    expect([...disk(dir)]).toEqual(EXPECTED);
  });

  it("reads the tree at the ref, not the working tree: a branch that re-points the target is not believed", () => {
    const dir = repo({ "src/agents.ts": AGENT, "eval-suites/s.eval-suite.ts": SUITES });
    commit(dir);
    writeFileSync(
      join(dir, "eval-suites/s.eval-suite.ts"),
      SUITES.replace("target: RefundAgent,", "target: TriageRouter,"),
    );
    expect([...gitOf(dir)]).toEqual(EXPECTED);
    expect(disk(dir).get("suite-policy:refunds")).toEqual(["triage-router"]);
  });

  it("skips node_modules, dist, .git, .stryker-tmp and coverage, on disk and in git: a decoy there is never read", () => {
    const decoys = Object.fromEntries(
      ["node_modules/x", "dist", ".stryker-tmp", "coverage", "a/dist/b"].map((folder, at) => [
        `${folder}/decoy${String(at)}.ts`,
        DECOY,
      ]),
    );
    const dir = repo({ "src/agents.ts": AGENT, "s.eval-suite.ts": SUITES, ...decoys });
    expect([...disk(dir)]).toEqual(EXPECTED);
    commit(dir);
    expect([...gitOf(dir)]).toEqual(EXPECTED);
  });

  it("each skipped folder alone is skipped", () => {
    for (const folder of ["node_modules", "dist", ".git", ".stryker-tmp", "coverage"]) {
      const dir = repo({
        "src/agents.ts": AGENT,
        "s.eval-suite.ts": SUITES,
        [`${folder}/decoy.ts`]: DECOY,
      });
      expect([...disk(dir)], folder).toEqual(EXPECTED);
    }
  });

  it("reads files that end in .ts only, whatever else holds a class", () => {
    const dir = repo({
      "src/agents.ts": AGENT,
      "s.eval-suite.ts": SUITES,
      "decoy.js": DECOY,
      "decoy.md": DECOY,
      "decoy.tsx": DECOY,
      "ts-notes": DECOY,
    });
    expect([...disk(dir)]).toEqual(EXPECTED);
    commit(dir);
    expect([...gitOf(dir)]).toEqual(EXPECTED);
  });

  it("reads a file of exactly the size cap and leaves a larger one", () => {
    const pad = (bytes: number, text: string): string =>
      `${text}\n${"/".repeat(Math.max(0, bytes - text.length - 1))}`;
    const inCap = repo({
      "agents.ts": pad(1_000_000, AGENT),
      "s.eval-suite.ts": SUITES,
    });
    expect([...disk(inCap)]).toEqual(EXPECTED);
    const over = repo({
      "agents.ts": pad(1_000_001, AGENT),
      "s.eval-suite.ts": SUITES,
    });
    expect(disk(over).size).toBe(0);
  });

  it("a link that is no file is not read", () => {
    const dir = repo({ "src/agents.ts": AGENT, "s.eval-suite.ts": SUITES });
    symlinkSync(join(dir, "missing-target"), join(dir, "link.ts"));
    expect([...disk(dir)]).toEqual(EXPECTED);
  });

  it("a project in a folder of the repository reads that folder only", () => {
    const dir = repo({
      "app/src/agents.ts": AGENT,
      "app/eval-suites/s.eval-suite.ts": SUITES,
      "other/agents.ts": DECOY,
    });
    commit(dir);
    expect([...gitOf(dir, "app")]).toEqual(EXPECTED);
    // the whole repository holds a class two files name alike: nothing is resolved
    expect(gitOf(dir, "").has("suite-policy:refunds")).toBe(false);
    expect([...disk(join(dir, "app"))]).toEqual(EXPECTED);
  });

  it("a ref that is none, or a text that cannot be read, resolves nothing at all: not what was read before it", () => {
    const dir = repo({ "a.ts": AGENT, "s.eval-suite.ts": SUITES });
    commit(dir);
    expect(gitOf(dir, "", "no-such-ref").size).toBe(0);
    const locked = repo({ "a.ts": AGENT, "s.eval-suite.ts": SUITES, "z-locked.ts": "x" });
    chmodSync(join(locked, "z-locked.ts"), 0o000);
    const first = disk(locked);
    chmodSync(join(locked, "z-locked.ts"), 0o644);
    // a user that can read anyway (root) reads it all; the others get nothing
    expect([0, EXPECTED.length]).toContain(first.size);
    expect(disk(join(locked, "no-such-folder")).size).toBe(0);
  });

  it("a class name two files declare alike is not resolved; a class that is no node resolves nothing", () => {
    const dir = repo({
      "a.ts": AGENT,
      "b.ts": AGENT.split("@Router")[0]?.replace("refund-agent", "other-agent") ?? "",
      "s.ts": SUITES,
    });
    const found = disk(dir);
    expect(found.has("suite-policy:refunds")).toBe(false);
    expect(found.get("suite-policy:triage")).toEqual(["triage-router"]);
    for (const none of [
      "plain",
      "named",
      "namespaced",
      "configured",
      "nameless",
      "literal",
      "dynamic",
      "flow",
      "nameless",
      "other-suite",
      "undefined",
      "on-other",
      "meta",
    ])
      expect(found.has(`suite-policy:${none}`), none).toBe(false);
  });

  it("a file the parser cannot take (ten thousand brackets deep) resolves nothing at all, not what other files said", () => {
    const deep = `${"(".repeat(10000)}1${")".repeat(10000)}`;
    const dir = repo({ "a.ts": AGENT, "b.ts": SUITES, "z.ts": `export const x = ${deep};\n` });
    expect(disk(dir).size).toBe(0);
    const without = repo({ "a.ts": AGENT, "b.ts": SUITES });
    expect([...disk(without)]).toEqual(EXPECTED);
  });

  it("a class declared twice in one file is declared alike for the suites that target it", () => {
    const dir = repo({
      "a.ts": `${AGENT}@Agent({ name: "again" })\nexport class RefundAgent {}\n`,
      "s.ts": SUITES,
    });
    expect(disk(dir).has("suite-policy:refunds")).toBe(false);
    expect(disk(dir).get("suite-policy:triage")).toEqual(["triage-router"]);
  });

  it("a decorated class with no name of its own stands in no suite", () => {
    const dir = repo({
      "a.ts": AGENT,
      "b.ts": '@Agent({ description: "d" })\nexport class RefundAgent {}\n',
      "s.ts": SUITES,
    });
    // the nameless class does not count as a second declaration of the class name
    expect(disk(dir).get("suite-policy:refunds")).toEqual(["refund-agent"]);
  });
});

describe("the nodes of the base's suites for the gate", () => {
  const contextOf = (cwd: string) =>
    asFixture<Parameters<typeof baseNodesForGate>[0]>({ io: { cwd } });

  it("with no ref, the working tree under the root", () => {
    const dir = repo({ "src/agents.ts": AGENT, "s.eval-suite.ts": SUITES });
    expect([...baseNodesForGate(contextOf(dir), undefined, dir)]).toEqual(EXPECTED);
  });

  it("with a ref, the tree at the ref under the project's folder of the repository, not the working tree", () => {
    const dir = repo({
      "app/src/agents.ts": AGENT,
      "app/s.eval-suite.ts": SUITES,
      "other/agents.ts": DECOY,
    });
    commit(dir);
    writeFileSync(
      join(dir, "app/s.eval-suite.ts"),
      SUITES.replace("target: RefundAgent,", "target: TriageRouter,"),
    );
    const found = baseNodesForGate(contextOf(dir), "main", join(dir, "app"));
    expect([...found]).toEqual(EXPECTED);
  });
});
