import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A git repository (its real path) with one commit, `HEAD`, holding `files` (a path from the top → its text). */
export function repoOf(files: Readonly<Record<string, string>>): string {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-repo-")));
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: top,
      stdio: "pipe",
    });
  };
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    writeFileSync(join(top, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return top;
}

/** A folder that is no repository. */
export const plainDir = (): string =>
  realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-plain-")));

/**
 * A branch named `undefined` at `HEAD`: where a rule reads the base branch only when one is named, a guard that lets `undefined`
 * through as a ref reads this one, and what it finds is told.
 */
export function branchNamedUndefined(top: string): void {
  execFileSync("git", ["branch", "undefined"], { cwd: top, stdio: "pipe" });
}
