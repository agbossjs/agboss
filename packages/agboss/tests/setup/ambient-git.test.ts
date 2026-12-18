/**
 * #1655: a test that spawns `git` in its scratch folder works on that folder's repository, even when
 * the run was started by a git hook, a rebase or a bisect (they export `GIT_DIR`, `GIT_INDEX_FILE`, …).
 * Before, such a run committed into, reset and deleted the files of the repository being committed.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { outputOf, runProcess } from "../helpers/process.js";
import { AMBIENT_GIT_VARIABLES, scrubAmbientGit } from "./ambient-git.js";

const repo = new URL("../../../../", import.meta.url).pathname;
const setupFile = new URL("./private-tmpdir.ts", import.meta.url).pathname;

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
const folder = (prefix: string): string => {
  const made = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  folders.push(made);
  return made;
};

describe("#1655 AC1: the variables that name a git repository are removed from a test's environment", () => {
  it("AC1: removes each repository-locating variable and returns what it held", () => {
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      AMBIENT_GIT_VARIABLES.map((name) => [name, `/x/${name}`]),
    );

    const removed = scrubAmbientGit(env);

    expect(env).toEqual({});
    expect([...removed.keys()]).toEqual([...AMBIENT_GIT_VARIABLES]);
    expect(removed.get("GIT_DIR")).toBe("/x/GIT_DIR");
  });

  it("AC1: keeps the identity, the configuration and the rest of the environment", () => {
    const env: NodeJS.ProcessEnv = {
      GIT_DIR: "/x",
      GIT_AUTHOR_NAME: "t",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1",
      PATH: "/bin",
    };

    scrubAmbientGit(env);

    expect(env).toEqual({
      GIT_AUTHOR_NAME: "t",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1",
      PATH: "/bin",
    });
  });

  it("AC1: this run's own environment names no repository", () => {
    for (const name of AMBIENT_GIT_VARIABLES) expect(process.env[name]).toBeUndefined();
  });
});

describe(
  "#1655 AC2: a git hook's variables do not reach the git a test spawns",
  { timeout: 120_000 },
  () => {
    const git = (cwd: string, ...args: string[]): Promise<string> =>
      outputOf("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).then(
        (out) => out.trim(),
      );

    /** A repository with one commit, standing for the one a hook is committing. */
    async function victim(): Promise<string> {
      const dir = folder("victim-");
      await git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n");
      await git(dir, "add", "-A");
      await git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "victim");
      return dir;
    }

    /** `vitest run` of one test that commits in its own scratch folder, with a hook's variables set. */
    async function runUnderHook(victimDir: string, setup: readonly string[]) {
      const project = folder("hooked-");
      symlinkSync(join(repo, "node_modules"), join(project, "node_modules"), "dir");
      mkdirSync(join(project, "tests"));
      writeFileSync(
        join(project, "vitest.config.mjs"),
        `export default { test: { include: ["tests/*.test.mjs"], setupFiles: ${JSON.stringify(setup)} } };\n`,
      );
      writeFileSync(
        join(project, "tests", "scratch.test.mjs"),
        [
          'import { execFileSync } from "node:child_process";',
          'import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { expect, it } from "vitest";',
          'it("git works on the test\'s own folder", () => {',
          '  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scratch-")));',
          '  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();',
          '  git("init", "-q");',
          '  writeFileSync(join(dir, "file"), "x");',
          '  git("add", "-A");',
          '  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "scratch");',
          '  expect(realpathSync(git("rev-parse", "--show-toplevel"))).toBe(dir);',
          "});",
        ].join("\n"),
      );
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")),
      );
      const run = await runProcess(
        process.execPath,
        [join(repo, "node_modules/vitest/vitest.mjs"), "run"],
        {
          cwd: project,
          env: {
            ...env,
            NO_COLOR: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_DIR: join(victimDir, ".git"),
            GIT_WORK_TREE: victimDir,
            GIT_INDEX_FILE: join(victimDir, ".git", "index"),
          },
        },
      );
      return { run, log: await git(victimDir, "log", "--format=%s", "main") };
    }

    it("AC2: with the setup file, the test's commit lands in its own folder and the hook's repository is untouched", async () => {
      const dir = await victim();

      const { run, log } = await runUnderHook(dir, [setupFile]);

      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(log).toBe("victim");
      expect(await git(dir, "status", "--porcelain")).toBe("");
    });

    it("AC2: without it the same test commits into the hook's repository (the control: the setup file is what protects it)", async () => {
      const dir = await victim();

      const { run, log } = await runUnderHook(dir, []);

      expect(run.status).not.toBe(0);
      expect(log).toContain("scratch");
    });
  },
);
