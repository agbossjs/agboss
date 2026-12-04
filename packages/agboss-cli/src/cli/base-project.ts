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

/** What the head's command line fixes: `--application` and `--project` hold for the base as they are given. */
export interface ProjectOptions {
  readonly application?: string;
  readonly project?: string;
}

/** The nearest folder above `file` that holds a `package.json` at `ref`; `fallback` when none (as the head's `projectRootOf`). */
function rootAtRef(cwd: string, ref: string, top: string, file: string, fallback: string): string {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    if (git(cwd, ["cat-file", "-e", `${ref}:${posix(relative(top, join(dir, "package.json")))}`]) !== undefined)
      return dir;
    if (dir === top) break;
  }
  return fallback;
}

/**
 * The base branch's project, found the way the head's is: `--application` if given, else the nearest `package.json`
 * from `cwd` that names an application, both read at `ref`. Undefined when the base names none.
 */
export function baseProjectOf(
  cwd: string,
  ref: string,
  options: ProjectOptions = {},
): BaseProject | undefined {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
  if (top === undefined) return undefined;
  const found = (application: string, root: string): BaseProject => ({
    application: posix(relative(top, application)),
    root: posix(relative(top, options.project === undefined ? root : resolve(cwd, options.project))),
  });
  if (options.application !== undefined) {
    const file = resolve(cwd, options.application);
    return found(file, rootAtRef(cwd, ref, top, file, cwd));
  }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const text = git(cwd, ["show", `${ref}:${posix(relative(top, join(dir, "package.json")))}`]);
    const application = text === undefined ? undefined : applicationOf(text);
    if (application !== undefined) {
      const file = resolve(dir, application);
      return found(file, rootAtRef(cwd, ref, top, file, cwd));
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
