import { execFileSync } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { devNull } from "node:os";
import { fail } from "./policy-area.js";

/** Trees whose code this process must never run: a pull request's checkout (`gate --pr`, #1467). */
const untrustedRoots = new Set<string>();

/** From now on no executable under `dir` is run as `git`, whatever `PATH` says. */
export function refuseCodeFrom(dir: string): void {
  untrustedRoots.add(resolve(dir));
}

/** Whether `entry` is `dir` or lies under it (a folder named `..x` under it is under it; `..` and `../x` are not). */
export const isUnder = (dir: string, entry: string): boolean => {
  const path = relative(dir, resolve(entry));
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/**
 * The folders of `PATH` that may hold the git: no relative entry (the working directory, an empty one included), none of the folders
 * a package installs executables into (an absolute path always has a separator before them), none under a refused tree.
 */
function trustedDirsOf(path: string | undefined): readonly string[] {
  // an unset PATH reads as one entry that is not absolute: none is kept
  return String(path)
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .filter((entry) => ![...untrustedRoots].some((dir) => isUnder(dir, entry)))
    .filter((entry) => !/[\\/]node_modules[\\/]\.bin[\\/]?$/u.test(entry));
}

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    // not there, or not to be run
  }
  return false;
};

/** The git the process's own `PATH` holds, as an absolute file, with an environment a change under review cannot steer; none when git is not installed. */
function trustedGitOf(): { readonly file: string; readonly env: NodeJS.ProcessEnv } | undefined {
  const dirs = trustedDirsOf(process.env.PATH);
  const names = process.platform === "win32" ? ["git.exe", "git.cmd"] : ["git"];
  const file = dirs.flatMap((dir) => names.map((name) => join(dir, name))).find(isExecutable);
  if (file === undefined) return undefined;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  env.PATH = dirs.join(delimiter);
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  return { file, env };
}

/** Runs git in `root` with the hardened options: no fsmonitor, no hooks, no quoting of paths. */
function gitRunnerOf(
  root: string,
  git: { readonly file: string; readonly env: NodeJS.ProcessEnv },
): (args: readonly string[]) => string {
  const { file, env } = git;
  return (args) =>
    execFileSync(
      file,
      [
        "-c",
        "core.fsmonitor=false",
        "-c",
        `core.hooksPath=${devNull}`,
        "-c",
        "core.quotepath=off",
        ...args,
      ],
      {
        cwd: root,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 1 << 28,
      },
    );
}

/** The files git lists in `root`: tracked and not ignored untracked ones; none (not a work tree) when `root` is outside git. */
export function gitListOf(
  root: string,
):
  | { all: string[]; tracked: Set<string>; ancestors: string[]; trackedAncestors: Set<string> }
  | undefined {
  const git = trustedGitOf();
  if (git === undefined) return undefined;
  const run = gitRunnerOf(root, git);
  try {
    if (run(["rev-parse", "--is-inside-work-tree"]).trim() !== "true") return undefined;
  } catch {
    return undefined;
  }
  try {
    const listed = (...flags: string[]): string[] =>
      run(["ls-files", "-z", ...flags])
        .split("\0")
        .filter((one) => one !== "");
    const tracked = new Set(listed("--cached"));
    // the files directly in each folder from the project's parent up to the git top-level (never deeper), as `../x`
    const depth = run(["rev-parse", "--show-prefix"])
      .trim()
      .split("/")
      .filter((one) => one !== "").length;
    const specs = Array.from({ length: depth }, (_, at) => `:(glob)${"../".repeat(at + 1)}*`);
    const ancestors =
      depth === 0 ? [] : listed("--cached", "--others", "--exclude-standard", "--", ...specs);
    const trackedAncestors = new Set(depth === 0 ? [] : listed("--cached", "--", ...specs));
    return {
      all: [...new Set([...tracked, ...listed("--others", "--exclude-standard")])],
      tracked,
      ancestors: [...new Set(ancestors)],
      trackedAncestors,
    };
  } catch {
    throw fail("git ls-files", "a list of the project's files that git could not give");
  }
}

/** Every path under `root` the walk may enter, as POSIX text; links and anything but files and folders are not skipped. */
export function walkOf(root: string, enters: (folder: string) => boolean): string[] {
  const found: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      // a repository's own folder and installed packages are never walked; the git list leaves them out too
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (enters(path)) visit(join(dir, entry.name), `${path}/`);
        continue;
      }
      found.push(path);
    }
  };
  visit(root, "");
  return found;
}

/**
 * Runs git (the absolute one of `trustedGitOf`, the hardened options, the sanitised environment) in `cwd` and
 * returns its output; throws when git is not installed or exits non-zero — never falls back to a `git` the
 * `PATH` of a tree under review could name.
 */
export function runTrustedGit(cwd: string, args: readonly string[]): string {
  const git = trustedGitOf();
  if (git === undefined) throw new Error("git is not installed on a trusted PATH");
  return gitRunnerOf(cwd, git)(args);
}
