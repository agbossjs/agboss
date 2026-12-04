import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * The base branch's own project (#1467, #1466): where its application is and what trust files its tree holds,
 * read from git. The branch under review cannot move the gate off by moving the application — the head's root is
 * no place to look for the base's registry.
 */

const git = (cwd: string, args: readonly string[]): string | undefined => {
  try {
    return execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return undefined;
  }
};

const TRUST_FILE = /(^|\/)(signers\.jsonl|eval\/approvals\.jsonl)$/;

/** The folders (from the top of the repository, `""` for the top) whose `signers.jsonl` or `eval/approvals.jsonl` the base tree holds, outside `node_modules`. */
export function baseTrustRootsOf(cwd: string, ref: string): readonly string[] {
  const names = git(cwd, ["ls-tree", "-r", "--name-only", "--full-tree", ref]) ?? "";
  const roots = names
    .split("\n")
    .filter((name) => TRUST_FILE.test(name) && !name.split("/").includes("node_modules"))
    .map((name) => name.replace(TRUST_FILE, ""));
  return [...new Set(roots.map((root) => root.replace(/\/$/, "")))];
}

/** Whether the base tree holds a registry or a ledger anywhere (outside `node_modules`). */
export const baseTreeHasTrustFiles = (cwd: string, ref: string): boolean =>
  baseTrustRootsOf(cwd, ref).length > 0;

/** Where the base branch's application and its project root are, as paths from the top of the repository. */
export interface BaseProject {
  readonly application: string;
  readonly root: string;
}

/** A path with its symbolic links resolved (git reports the top of the repository that way); itself when it does not exist. */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const posix = (path: string): string => path.split("\\").join("/");

/** The nearest folder above `file` that holds a `package.json` at `ref`; `fallback` when none (as the head's `projectRootOf`). */
function rootAtRef(cwd: string, ref: string, top: string, file: string, fallback: string): string {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    if (
      git(cwd, ["cat-file", "-e", `${ref}:${posix(relative(top, join(dir, "package.json")))}`]) !==
      undefined
    )
      return dir;
    if (dir === top) break;
  }
  return fallback;
}

/**
 * The base branch's project, from the base tree alone: the nearest `package.json` from `cwd` up, read at `ref`, that
 * names an application. The head's `--application` and `--project` are never consulted, so the head cannot say where the
 * base's trust files are. Undefined when the base names none.
 */
export function baseProjectOf(cwd: string, ref: string): BaseProject | undefined {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
  if (top === undefined) return undefined;
  const found = (application: string, root: string): BaseProject => ({
    application: posix(relative(top, application)),
    root: posix(relative(top, root)),
  });
  for (let dir = real(resolve(cwd)); ; dir = dirname(dir)) {
    const text = git(cwd, ["show", `${ref}:${posix(relative(top, join(dir, "package.json")))}`]);
    const application = text === undefined ? undefined : applicationOf(text);
    if (application !== undefined) {
      const file = resolve(dir, application);
      return found(file, rootAtRef(cwd, ref, top, file, real(cwd)));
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
  return posix(relative(top, real(path)));
}

/** The folder of the nearest `package.json` at `ref` from `cwd` up (from the top of the repository, `""` for the top): the base's own project root. */
export function baseNearestRootOf(cwd: string, ref: string): string {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
  if (top === undefined) return "";
  for (let dir = real(resolve(cwd)); ; dir = dirname(dir)) {
    const found = git(cwd, [
      "cat-file",
      "-e",
      `${ref}:${posix(relative(top, join(dir, "package.json")))}`,
    ]);
    if (found !== undefined) return posix(relative(top, dir));
    if (dir === top || dirname(dir) === dir) return "";
  }
}
