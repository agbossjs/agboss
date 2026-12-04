/**
 * #863: `agboss eval run --affected` and `agboss eval plan` on a project that imports the framework by its package
 * name (so the analyzer reads and digests its components). Each test works on a copy of the fixture project: it
 * saves the baselines, changes one thing, and asks which suites that change touched.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  readonly app: string;
  /** A person's own run on a terminal (`--trigger local`): the baselines in the working tree are trusted. */
  readonly eval: (...args: string[]) => ReturnType<typeof agboss>;
  /** The same command as a gate runs it: no terminal, the environment given. */
  readonly gate: (env: NodeJS.ProcessEnv, ...args: string[]) => ReturnType<typeof agboss>;
  readonly edit: (file: string, from: string, to: string) => void;
}

/** A copy of the fixture project outside the repository, its fixtures of the framework named by path. */
function project(): Project {
  const root = mkdtempSync(join(tmpdir(), "agboss-affected-"));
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
  return projectAt(root);
}

function projectAt(root: string): Project {
  const app = join(root, "desk.application.ts");
  return {
    root,
    app,
    eval: (...args) =>
      agboss(["eval", ...args, "--application", app, "--trigger", "local"], root, {}, true),
    gate: (env, ...args) => agboss(["eval", ...args, "--application", app], root, env),
    edit: (file, from, to) => {
      const path = join(root, file);
      const text = readFileSync(path, "utf8");
      if (!text.includes(from)) throw new Error(`${file} has no "${from}"`);
      writeFileSync(path, text.replace(from, to));
    },
  };
}

/** The same project in a folder of its own, so that nothing the process loaded is read again. */
function copied(from: Project): Project {
  const root = mkdtempSync(join(tmpdir(), "agboss-affected-"));
  roots.push(root);
  cpSync(from.root, root, { recursive: true });
  return projectAt(root);
}

/** A project whose baselines are saved: every suite has run once. */
async function saved(): Promise<Project> {
  const one = project();
  const call = await one.eval("run", "--all", "--save-baseline");
  expect(call.stderr).toBe("");
  expect(call.code).toBe(0);
  return one;
}

interface Planned {
  readonly suite: string;
  readonly isSelected: boolean;
  readonly isAffected: boolean | null;
  readonly reasons: readonly { code: string; part?: string; itemId?: string }[];
}

const planOf = async (one: Project, ...args: string[]): Promise<readonly Planned[]> => {
  const call = await one.eval("plan", "--json", ...args);
  expect(call.code).toBe(0);
  return (envelope(call).result as { suites: Planned[] }).suites;
};

const reasonCodes = (found: Planned | undefined): string[] =>
  (found?.reasons ?? []).map((one) => one.part ?? one.itemId ?? one.code);

describe("eval run --affected", () => {
  it("runs nothing when nothing changed since the baselines, and says which baseline each suite was proven against", async () => {
    const one = await saved();
    const call = await one.eval("run", "--affected", "--json");

    expect(call.code).toBe(0);
    const result = envelope(call).result as {
      suites: unknown[];
      skipped: { suite: string; reason: string; baseline: { file: string } }[];
    };
    expect(result.suites).toEqual([]);
    expect(result.skipped.map((found) => [found.suite, found.reason, found.baseline.file])).toEqual(
      [
        [
          "second-eval-suite",
          "unaffected",
          "eval-suites/baselines/second-eval-suite.baseline.json",
        ],
        [
          "steady-eval-suite",
          "unaffected",
          "eval-suites/baselines/steady-eval-suite.baseline.json",
        ],
      ],
    );
  });

  it("runs every suite that has no baseline yet, and gives the reason", async () => {
    const call = await project().eval("run", "--affected");

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("affected: second-eval-suite — it has no full baseline");
    expect(call.stdout).toContain("2 suites · spent $");
  });

  it("a changed prompt of a component runs the workflow suites", async () => {
    const one = await saved();
    one.edit("desk.application.ts", "Look the order up.", "Look the order up, please.");
    const call = await one.eval("run", "--affected");

    expect(call.stdout).toContain("affected: steady-eval-suite — applicationDigest changed");
    expect(call.stdout).toContain("2 suites · spent $");
  });

  it("a reformatted source runs nothing: the closure's digest does not read formatting", async () => {
    const one = await saved();
    one.edit(
      "desk.application.ts",
      "export class LookupAgent {}",
      "// a note\nexport class LookupAgent {\n}",
    );
    const call = await one.eval("run", "--affected", "--json");

    expect((envelope(call).result as { suites: unknown[] }).suites).toEqual([]);
  });

  it("a data file the closure cannot see (a profile's yaml, a prompt text) runs the suites", async () => {
    const one = await saved();
    writeFileSync(join(one.root, "model.config.yaml"), "models: {}\n");
    const added = await planOf(one, "--affected");
    expect(added.map((found) => found.isAffected)).toEqual([true, true]);
    // any new file of the project is the policy too (#1466), and the closure cannot see this one
    expect(reasonCodes(added[0])).toEqual(["projectPolicy", "applicationDigest"]);
  });

  it("--suite and --affected are exclusive: --affected chooses among every suite", async () => {
    const call = await project().eval("run", "--affected", "--suite", "steady-eval-suite");

    expect(call.code).toBe(2);
    expect(call.stderr).toContain("option --affected cannot be given with --suite");
  });

  it("--save-baseline saves the suites that ran and leaves the others' baselines as they were", async () => {
    const one = await saved();
    const file = join(one.root, "eval-suites/baselines/second-eval-suite.baseline.json");
    const before = readFileSync(file, "utf8");
    one.edit("desk.application.ts", "Look the order up.", "Look the order up, please.");
    rmSync(join(one.root, "eval-suites/baselines/steady-eval-suite.baseline.json"));
    const call = await one.eval("run", "--affected", "--save-baseline");

    expect(call.stderr).toBe("");
    expect(call.code).toBe(0);
    expect(readFileSync(file, "utf8")).not.toBe(before);
    expect(readFileSync(file, "utf8")).toContain("applicationDigest");
  });
});

describe("what moves a suite into the plan (fail safe: the analyzer must prove a suite unchanged)", () => {
  it("a tsconfig the runtime reads changes the project policy and so every suite (decision 80)", async () => {
    const one = project();
    writeFileSync(
      join(one.root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", useDefineForClassFields: false } }),
    );
    expect((await one.eval("run", "--all", "--save-baseline")).code).toBe(0);
    expect((await planOf(one, "--affected")).map((found) => found.isAffected)).toEqual([
      false,
      false,
    ]);

    writeFileSync(
      join(one.root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", useDefineForClassFields: true } }),
    );
    const after = await planOf(one, "--affected");

    expect(after.map((found) => found.isAffected)).toEqual([true, true]);
    expect(after.map(reasonCodes)).toEqual([["projectPolicy"], ["projectPolicy"]]);
  });

  it("a lockfile change (a dependency bump) runs every suite", async () => {
    const one = project();
    writeFileSync(join(one.root, "package-lock.json"), '{ "packages": { "a": "1" } }');
    expect((await one.eval("run", "--all", "--save-baseline")).code).toBe(0);
    writeFileSync(join(one.root, "package-lock.json"), '{ "packages": { "a": "2" } }');

    expect((await planOf(one, "--affected")).map(reasonCodes)).toEqual([
      ["lockfileDigest", "projectPolicy"],
      ["lockfileDigest", "projectPolicy"],
    ]);
  });

  it("a case that changed moves its suite only", async () => {
    const one = await saved();
    // the suite's module is loaded once per process: the changed project is a copy, as a next `agboss` run would read it
    const next = copied(one);
    next.edit("eval-suites/steady.eval-suite.ts", "Where is order 7?", "Where is order 7 now?");
    const found = await planOf(next, "--affected");

    expect(found.map((suite) => [suite.suite, suite.isAffected])).toEqual([
      ["second-eval-suite", false],
      ["steady-eval-suite", true],
    ]);
    expect(reasonCodes(found[1])).toEqual(["case:steady-eval-suite/looks-order-7-up"]);
  });

  it("a dynamic import with a computed argument leaves the closure incomplete: the suites run", async () => {
    const one = await saved();
    one.edit(
      "desk.application.ts",
      "execute({ orderId }: OrderLookupDto): Promise<OrderStatusDto> {",
      "execute({ orderId }: OrderLookupDto): Promise<OrderStatusDto> {\n    void import(orderId);",
    );
    const found = await planOf(one, "--affected");

    expect(found.map((suite) => suite.isAffected)).toEqual([true, true]);
    expect(found[0]?.reasons.map((reason) => reason.code)).toContain("closure-incomplete");
  });

  it("a baseline that is not an agboss baseline cannot prove anything", async () => {
    const one = await saved();
    writeFileSync(
      join(one.root, "eval-suites/baselines/steady-eval-suite.baseline.json"),
      "{ nope",
    );
    const found = await planOf(one, "--affected");

    expect(found.map((suite) => suite.isAffected)).toEqual([false, true]);
    expect(found[1]?.reasons.map((reason) => reason.code)).toEqual(["baseline-unreadable"]);
  });
});

describe("--affected <base-ref>: each baseline as the ref has it", () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
      { cwd, stdio: "ignore" },
    );
  };

  it("compares the code now with the baselines at the ref; a suite with none there is affected", async () => {
    const one = await saved();
    git(one.root, "init", "-q");
    git(one.root, "add", ".");
    git(one.root, "commit", "-q", "-m", "baselines");
    expect((await planOf(one, "--affected", "HEAD")).map((found) => found.isAffected)).toEqual([
      false,
      false,
    ]);

    // a baseline edited in the working tree after the ref is not what the ref holds
    rmSync(join(one.root, "eval-suites/baselines/steady-eval-suite.baseline.json"));
    expect((await planOf(one, "--affected")).map((found) => found.isAffected)).toEqual([
      false,
      true,
    ]);
    expect((await planOf(one, "--affected", "HEAD")).map((found) => found.isAffected)).toEqual([
      false,
      false,
    ]);

    git(one.root, "checkout", "-q", "--orphan", "empty");
    git(one.root, "rm", "-rqf", "--cached", ".");
    git(one.root, "commit", "-q", "--allow-empty", "-m", "empty");
    const none = await planOf(one, "--affected", "empty");
    expect(none.map((found) => found.reasons.map((reason) => reason.code))).toEqual([
      ["no-baseline"],
      ["no-baseline"],
    ]);
  });

  it("an unknown ref and a project that is no repository are usage errors", async () => {
    const one = await saved();
    const outside = await one.eval("run", "--affected", "main");
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain("option --affected <base-ref> needs a git repository");

    git(one.root, "init", "-q");
    const unknown = await one.eval("plan", "--affected", "no-such-ref");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain(
      'option --affected: no commit "no-such-ref" in this repository',
    );
  });
});

describe("eval plan", () => {
  it("counts the runs, the variants and the judge calls at $0, and prices them by the baselines", async () => {
    const one = await saved();
    const call = await one.eval("plan", "--json", "--mode", "stability");

    expect(call.code).toBe(0);
    const plan = envelope(call).result as {
      kind: string;
      schemaVersion: number;
      select: string;
      options: { mode: string; tier: string };
      suites: {
        suite: string;
        kind: string;
        file: string;
        plan: { runsPerCase: number; executions: number; isMetamorphic: boolean };
        estimate: { usd: number | null };
      }[];
      totals: { suites: number; selected: number; executions: number; usd: number | null };
    };
    expect(plan).toMatchObject({
      kind: "agboss.eval-plan",
      schemaVersion: 1,
      select: "all",
      options: { mode: "stability", tier: "full" },
    });
    expect(
      plan.suites.map((found) => [
        found.suite,
        found.kind,
        found.file,
        found.plan.runsPerCase,
        found.plan.executions,
      ]),
    ).toEqual([
      ["second-eval-suite", "workflow", "eval-suites/second.eval-suite.ts", 2, 4],
      ["steady-eval-suite", "workflow", "eval-suites/steady.eval-suite.ts", 3, 3],
    ]);
    expect(plan.suites.every((found) => found.plan.isMetamorphic)).toBe(true);
    expect(plan.totals).toMatchObject({ suites: 2, selected: 2, executions: 7 });
    expect(plan.totals.usd).toBeGreaterThan(0);
  });

  it("--runs and --tier change the count; --tier core leaves the full-tier case out", async () => {
    const one = await saved();
    const call = await one.eval(
      "plan",
      "--json",
      "--runs",
      "5",
      "--tier",
      "core",
      "--suite",
      "second-eval-suite",
    );

    const suites = (
      envelope(call).result as { suites: { plan: { cases: { name: string; runs: number }[] } }[] }
    ).suites;
    expect(suites).toHaveLength(1);
    expect(suites[0]?.plan.cases).toMatchObject([{ name: "also-order-7", runs: 5 }]);
  });

  it("without a baseline the price is unknown, never zero", async () => {
    const found = await project().eval("plan", "--json");
    const suites = (
      envelope(found).result as {
        suites: { estimate: { usd: number | null; unpricedCases: number } }[];
      }
    ).suites;

    expect(suites.map((one) => one.estimate.usd)).toEqual([null, null]);
  });

  it("--affected marks what the run would skip, with the reasons; the selectors are exclusive; a bad --runs is a usage error naming eval plan", async () => {
    const one = await saved();
    const found = await planOf(one, "--affected");
    expect(found.map((suite) => [suite.isSelected, suite.isAffected])).toEqual([
      [false, false],
      [false, false],
    ]);

    const mixed = await one.eval("plan", "--all", "--affected");
    expect(mixed.code).toBe(2);
    expect(mixed.stderr).toContain("--suite, --all and --affected are exclusive");
    const bad = await one.eval("plan", "--runs", "0");
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("option --runs needs a whole number from 1");
  });
});

describe("outside a person's own terminal run the baselines of the working tree are not trusted", () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
      { cwd, stdio: "ignore" },
    );
  };
  const committedProject = async (): Promise<Project> => {
    const one = await saved();
    git(one.root, "init", "-q");
    git(one.root, "add", ".");
    git(one.root, "commit", "-q", "-m", "baselines");
    return one;
  };
  const PULL_REQUEST = { CI: "true", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" };
  const selectedBy = async (
    one: Project,
    env: NodeJS.ProcessEnv,
    ...args: string[]
  ): Promise<readonly Planned[]> => {
    const call = await one.gate(env, "plan", "--json", ...args);
    expect(call.code).toBe(0);
    return (envelope(call).result as { suites: Planned[] }).suites;
  };

  it("needs a base ref: --affected alone is a usage error", async () => {
    const one = await committedProject();
    for (const env of [{}, PULL_REQUEST]) {
      const call = await one.gate(env, "plan", "--affected");
      expect(call.code).toBe(2);
      expect(call.stderr).toContain("option --affected needs a <base-ref> here");
    }
    const run = await one.gate(PULL_REQUEST, "run", "--affected");
    expect(run.code).toBe(2);
  });

  it("with a base ref, a pull request skips what the ref's baselines prove unchanged", async () => {
    const one = await committedProject();

    expect(
      (await selectedBy(one, PULL_REQUEST, "--affected", "HEAD")).map((s) => s.isAffected),
    ).toEqual([false, false]);
  });

  it("refuses to skip a suite whose baseline in the working tree is not the ref's", async () => {
    const one = await committedProject();
    const file = join(one.root, "eval-suites/baselines/steady-eval-suite.baseline.json");
    writeFileSync(file, `${readFileSync(file, "utf8")}\n`);
    rmSync(join(one.root, "eval-suites/baselines/second-eval-suite.baseline.json"));
    const found = await selectedBy(one, PULL_REQUEST, "--affected", "HEAD");

    expect(found.map((s) => [s.suite, s.isAffected])).toEqual([
      ["second-eval-suite", true],
      ["steady-eval-suite", true],
    ]);
    expect(found.every((s) => s.reasons.some((r) => r.code === "baseline-modified"))).toBe(true);
    // a person's own terminal run trusts its working tree, as before
    expect(
      (await planOf(one, "--affected", "HEAD")).map((s) => s.reasons.map((r) => r.code)),
    ).toEqual([[], []]);
  });

  it.each([
    [
      "a push to a protected branch",
      { CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_PROTECTED: "true" },
    ],
    ["a push", { CI: "true", GITHUB_EVENT_NAME: "push" }],
    ["a merge queue", { CI: "true", GITHUB_EVENT_NAME: "merge_group" }],
    ["a protected ref whatever the event", { ...PULL_REQUEST, GITHUB_REF_PROTECTED: "true" }],
    ["a CI that names no event", { CI: "true" }],
    ["a GitLab pipeline", { GITLAB_CI: "true" }],
    ["a schedule", { CI: "true", GITHUB_EVENT_NAME: "schedule" }],
    ["a release", { CI: "true", GITHUB_EVENT_NAME: "release" }],
  ])("%s ignores --affected: every suite is selected", async (_name, env) => {
    const one = await committedProject();
    const found = await selectedBy(one, env, "--affected", "HEAD");

    expect(found.map((s) => [s.isSelected, s.isAffected])).toEqual([
      [true, true],
      [true, true],
    ]);
    const run = await one.gate(env, "run", "--affected");
    expect(run.stdout).toContain("2 suites · spent $");
  });

  it("a .env of the project cannot say the run is a pull request: the trigger is the process's own environment", async () => {
    const one = await committedProject();
    writeFileSync(
      join(one.root, ".env"),
      "GITHUB_EVENT_NAME=pull_request\nCI=true\nGITHUB_REF_PROTECTED=false\n",
    );
    const protectedPush = { CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_PROTECTED: "true" };
    // the variable the real environment lacks is the one the file would fill in
    const noEvent = { CI: "true" };
    for (const env of [protectedPush, noEvent]) {
      const call = await one.gate(env, "plan", "--json", "--affected", "HEAD");
      expect(call.code).toBe(0);
      const found = (envelope(call).result as { suites: Planned[]; trigger: string }).suites;
      expect(found.map((s) => [s.isSelected, s.isAffected])).toEqual([
        [true, true],
        [true, true],
      ]);
      // under CI the project's .env is not read at all (#863): nothing of it to be warned about
      expect(call.stderr).not.toContain("is ignored");
      const run = await one.gate(env, "run", "--affected", "HEAD");
      expect(run.stdout).toContain("2 suites · spent $");
    }
  });
});
