/**
 * #863: `agboss eval status` — where the evaluation of a project stands at $0: each suite with its baseline's
 * freshness (and why it is not fresh), what waits, the derived cache, and the exact next command; the JSON is
 * `agboss.eval-status`. Each test works on a copy of the fixture project outside the repository.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nextStepOf, type StatusSuite } from "../../src/eval/status-parts.js";
import { agboss, envelope } from "./agboss.js";

const SOURCE = new URL("../fixtures/cli/affected", import.meta.url).pathname;
const FRAMEWORK_FIXTURES = new URL("../../../agboss/tests/flow/fixtures/", import.meta.url)
  .pathname;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Status {
  readonly kind: string;
  readonly schemaVersion: number;
  readonly check: { isOk: boolean; problems: unknown[] };
  readonly suites: {
    suite: string;
    kind: string;
    cases: number;
    baseline: { file: string; freshness: string };
    reasons: { code: string }[];
  }[];
  readonly cache: { files: number; bytes: number; isTrackedInGit: boolean; isLink: boolean };
  readonly next: { stage: string; command: string; why: string };
  readonly versions: { cliVersion: string; coreVersion?: string };
}

function project(): { root: string; app: string } {
  const root = mkdtempSync(join(tmpdir(), "agboss-status-"));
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
  return { root, app };
}

const run = (one: { root: string; app: string }, ...args: string[]) =>
  agboss(["eval", ...args, "--application", one.app, "--trigger", "local"], one.root, {}, true);

const statusOf = async (one: { root: string; app: string }, ...args: string[]): Promise<Status> => {
  const call = await run(one, "status", "--json", ...args);
  expect(call.code, call.stderr).toBe(0);
  return envelope(call).result as Status;
};

describe("agboss eval status", () => {
  it("a project with no baseline: every suite is missing, and the next step saves one", async () => {
    const status = await statusOf(project());

    expect(status.kind).toBe("agboss.eval-status");
    expect(status.schemaVersion).toBe(1);
    expect(status.check.isOk).toBe(true);
    expect(status.suites.map((one) => [one.suite, one.baseline.freshness])).toEqual([
      ["second-eval-suite", "missing"],
      ["steady-eval-suite", "missing"],
    ]);
    expect(status.suites.every((one) => one.cases > 0)).toBe(true);
    // a baseline comes before a signature: until one exists an unsigned item is a notice (Day 0)
    expect(status.next.stage).toBe("baseline");
    expect(status.next.command).toBe("agboss eval run --suite second-eval-suite --save-baseline");
    expect(status.cache).toMatchObject({ files: 0, bytes: 0, isTrackedInGit: false });
    expect(status.versions.cliVersion).toMatch(/^\d+\.\d+\.\d+/u);
  });

  it("saved baselines are fresh; a change the baselines were not measured against makes them stale, with the reason", async () => {
    const one = project();
    const saved = await run(one, "run", "--all", "--save-baseline");
    expect(saved.code, saved.stderr).toBe(0);

    const fresh = await statusOf(one);
    expect(fresh.suites.map((found) => found.baseline.freshness)).toEqual(["fresh", "fresh"]);
    expect(["review", "gate"]).toContain(fresh.next.stage);

    writeFileSync(
      one.app,
      readFileSync(one.app, "utf8").replace("Look the order up.", "Look the order up, please."),
    );
    const stale = await statusOf(one);
    expect(stale.suites.some((found) => found.baseline.freshness === "stale")).toBe(true);
    expect(stale.suites.find((found) => found.baseline.freshness === "stale")?.reasons).not.toEqual(
      [],
    );
    expect(stale.next.stage).toBe("run");
    expect(stale.next.command).toBe("agboss eval run --affected --save-baseline");
  });

  it("the cache's size is counted from its regular files only, and a link in its place is a finding, not followed", async () => {
    const one = project();
    mkdirSync(join(one.root, ".agboss", "eval-cache"), { recursive: true });
    writeFileSync(join(one.root, ".agboss", "eval-cache", "a.json"), "12345");
    writeFileSync(join(one.root, ".agboss", "eval-cache", "b.json"), "123");

    const status = await statusOf(one);

    expect(status.cache).toMatchObject({ files: 2, bytes: 8, isLink: false });
  });

  it("is registered: eval status --help names it and an unknown eval subcommand is still exit 2", async () => {
    const help = await agboss(["eval", "status", "--help"], process.cwd());
    const unknown = await agboss(["eval", "nope"], process.cwd());

    expect(help.code).toBe(0);
    expect(help.stdout).toContain("agboss eval status");
    expect(unknown.code).toBe(2);
  });
});

const suite = (name: string, freshness: StatusSuite["baseline"]["freshness"]): StatusSuite => ({
  suite: name,
  kind: "workflow",
  cases: 2,
  baseline: { file: `${name}.baseline.json`, freshness },
  reasons: [],
  drafts: 0,
});

describe("the next step of eval status: the first thing that is not in order", () => {
  const state = {
    checkProblems: 0,
    suites: [suite("a-eval-suite", "fresh")],
    waiting: 0,
    isCacheTracked: false,
  };

  it("in order of what blocks the next one: check, a suite, a baseline, a signature, the tracked cache, the gate", () => {
    expect(nextStepOf({ ...state, checkProblems: 2, waiting: 3 })).toMatchObject({
      stage: "check",
      command: "agboss check",
    });
    expect(nextStepOf({ ...state, suites: [] }).stage).toBe("write-suite");
    expect(nextStepOf({ ...state, waiting: 3 })).toMatchObject({
      stage: "review",
      command: "agboss eval review",
    });
    expect(nextStepOf({ ...state, waiting: 3, suites: [suite("a", "missing")] }).stage).toBe(
      "baseline",
    );
    expect(nextStepOf({ ...state, suites: [suite("a", "fresh"), suite("b", "missing")] })).toEqual({
      stage: "baseline",
      command: "agboss eval run --suite b --save-baseline",
      why: "the baseline of b is missing",
    });
    expect(nextStepOf({ ...state, suites: [suite("a", "stale")] }).stage).toBe("run");
    expect(nextStepOf({ ...state, suites: [suite("a", "unreadable")] }).stage).toBe("baseline");
    expect(nextStepOf({ ...state, suites: [suite("a", "unknown")] }).stage).toBe("baseline");
    expect(nextStepOf({ ...state, isCacheTracked: true }).command).toBe(
      "git rm --cached -r .agboss/eval-cache",
    );
    expect(nextStepOf(state)).toMatchObject({
      stage: "gate",
      command: "agboss gate run pull-request",
    });
  });
});
