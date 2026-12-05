/**
 * #863, decisions 26 and 40: `agboss gate check` fails (exit 7, `[eval.cache-tracked-in-git]`) while git tracks a
 * file of `.agboss/eval-cache/` — the cache is derived from one machine's runs, never from the repository. It is a
 * data check (git's list, no module of the project loaded), so `--pr` runs it; a project whose cache is ignored (or
 * that has none, or sits outside git) is told nothing.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

interface CheckResult {
  readonly checks: readonly string[];
  readonly deferred: readonly string[];
  readonly problems: readonly { file: string; code: string; message: string }[];
}

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "ignore",
  });
};

type Cache = "tracked" | "ignored" | "link" | "none";

/** A trusted checkout holding a pull request's project in `./pr`, a git work tree (or not), with the cache as asked. */
function workspace(cache: Cache, isGit = true): string {
  const trusted = realpathSync(mkdtempSync(join(tmpdir(), "agboss-cache-tracked-")));
  const pr = join(trusted, "pr");
  mkdirSync(join(pr, "src"), { recursive: true });
  writeFileSync(
    join(pr, "package.json"),
    '{"name":"desk","agboss":{"application":"src/desk.application.ts"}}',
  );
  writeFileSync(join(pr, "src", "desk.application.ts"), "export {};\n");
  writeFileSync(join(pr, "gates.yaml"), "gates:\n  pull-request: {}\n");
  if (isGit) git(pr, "init", "-q", "-b", "main");
  mkdirSync(join(pr, ".agboss"));
  if (cache === "link") {
    mkdirSync(join(pr, "elsewhere"));
    symlinkSync(join(pr, "elsewhere"), join(pr, ".agboss", "eval-cache"));
  } else if (cache !== "none") {
    mkdirSync(join(pr, ".agboss", "eval-cache"));
    for (const name of ["a.json", "b.json"])
      writeFileSync(join(pr, ".agboss", "eval-cache", name), "{}");
  }
  if (cache === "ignored") writeFileSync(join(pr, ".gitignore"), ".agboss/\n");
  if (isGit && (cache === "tracked" || cache === "link")) git(pr, "add", "-f", ".agboss");
  return trusted;
}

const check = (trusted: string) =>
  agboss(["gate", "check", "pull-request", "--pr", "pr", "--json"], trusted);

describe("agboss gate check --pr: a tracked eval cache", () => {
  it("a tracked cache file is [eval.cache-tracked-in-git], exit 7, with the way out; the check is not deferred", async () => {
    const call = await check(workspace("tracked"));

    expect(call.code, call.stderr).toBe(7);
    const result = envelope(call).result as CheckResult;
    expect(result.checks).toContain("eval-cache");
    expect(result.deferred).not.toContain("eval-cache");
    expect(result.problems).toEqual([
      {
        file: expect.any(String),
        code: "eval.cache-tracked-in-git",
        message: expect.stringContaining(
          "2 file(s) of .agboss/eval-cache/ are tracked by git: .agboss/eval-cache/a.json, .agboss/eval-cache/b.json",
        ),
      },
    ]);
    expect(result.problems[0]?.message).toContain("git rm --cached -r .agboss/eval-cache");
  });

  it("a tracked link in place of the folder is tracked too", async () => {
    const call = await check(workspace("link"));

    expect(call.code, call.stderr).toBe(7);
    expect((envelope(call).result as CheckResult).problems[0]?.message).toContain(
      "1 file(s) of .agboss/eval-cache/ are tracked by git: .agboss/eval-cache —",
    );
  });

  it("an ignored cache, a project without one and a tree outside git are told nothing", async () => {
    for (const trusted of [workspace("ignored"), workspace("none"), workspace("tracked", false)]) {
      const call = await check(trusted);

      expect(call.code, call.stderr).toBe(0);
      expect((envelope(call).result as CheckResult).checks).not.toContain("eval-cache");
    }
  });
});
