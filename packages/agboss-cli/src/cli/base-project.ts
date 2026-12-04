import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";

/**
 * The base branch's own project (#1467, #1466): where its application is and what trust files its tree holds,
 * read from git. The branch under review cannot move the gate off by moving the application — the head's root is
 * no place to look for the base's registry.
 */

const git = (cwd: string, args: readonly string[]): string | undefined => {
  try {
    return execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return undefined;
  }
};

const TRUST_FILE = /(^|\/)(signers\.jsonl|eval\/approvals\.jsonl)$/;

/** Whether the base tree holds a registry or a ledger anywhere (outside `node_modules`). */
export function baseTreeHasTrustFiles(cwd: string, ref: string): boolean {
  const names = git(cwd, ["ls-tree", "-r", "--name-only", "--full-tree", ref]);
  return (
    names !== undefined &&
    names
      .split("\n")
      .some((name) => TRUST_FILE.test(name) && !name.split("/").includes("node_modules"))
  );
}

/** Where the base branch's application and its project root are, as paths from the top of the repository. */
export interface BaseProject {
  readonly application: string;
  readonly root: string;
}

const posix = (path: string): string => path.split("\\").join("/");

/** The base branch's `package.json` nearest to `cwd` that names an application; none when the base names none. */
export function baseProjectOf(cwd: string, ref: string): BaseProject | undefined {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
  if (top === undefined) return undefined;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const text = git(cwd, ["show", `${ref}:${posix(relative(top, join(dir, "package.json")))}`]);
    if (text !== undefined) {
      const application = applicationOf(text);
      if (application !== undefined)
        return {
          application: posix(relative(top, resolve(dir, application))),
          root: posix(relative(top, dir)),
        };
    }
    if (dir === top || dirname(dir) === dir) return undefined;
  }
}

function applicationOf(text: string): string | undefined {
  try {
    const value = (JSON.parse(text) as { agboss?: { application?: unknown } }).agboss?.application;
    return typeof value === "string" && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A path as the base's top-of-repository form. */
export function fromTop(cwd: string, path: string): string {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim() ?? cwd;
  return posix(relative(top, path));
}
