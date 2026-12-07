/**
 * #1466, #1467 (ADR-0038): how the gate runs git on a project it does not trust — the one git of a PATH it cleaned, the options and
 * the environment it hardened, the folders it refuses — and the files git (or a walk where there is no git) lists.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  gitListOf,
  isUnder,
  refuseCodeFrom,
  runTrustedGit,
  walkOf,
} from "../../src/eval/policy-git.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-policy-git-")));
let seq = 0;
const folder = (...parts: string[]): string => {
  const dir = join(root, `t${String(seq++)}`, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A `git` that says who it was: its tag, its arguments, its folder and its environment, and what it wrote to stderr. */
const fakeGit = (dir: string, tag: string, exit = 0): void => {
  const file = join(dir, "git");
  writeFileSync(
    file,
    `#!/bin/sh\necho "tag=${tag}"\necho "cwd=$(pwd -P)"\nfor a in "$@"; do echo "arg=$a"; done\n/usr/bin/env | while IFS= read -r l; do echo "env=$l"; done\necho oops >&2\nexit ${String(exit)}\n`,
  );
  chmodSync(file, 0o755);
};

const savedPath = process.env.PATH;
const savedEnv = { ...process.env };
afterEach(() => {
  process.env.PATH = savedPath;
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, savedEnv);
});

const lines = (output: string, prefix: string): string[] =>
  output
    .split("\n")
    .filter((one) => one.startsWith(prefix))
    .map((one) => one.slice(prefix.length));

describe("the git the gate runs", () => {
  it("is the one of the PATH it kept, run in the folder asked, with the options that stop a repository's own code", () => {
    const bin = folder();
    fakeGit(bin, "trusted");
    process.env.PATH = bin;
    const cwd = folder();

    const output = runTrustedGit(cwd, ["status", "-z"]);

    expect(lines(output, "tag=")).toEqual(["trusted"]);
    expect(lines(output, "cwd=")).toEqual([cwd]);
    expect(lines(output, "arg=")).toEqual([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.quotepath=off",
      "status",
      "-z",
    ]);
  });

  it("drops a relative entry of the PATH, the folders a package installs executables into, and a tree it refuses", () => {
    const good = folder();
    fakeGit(good, "good");
    const installed = folder("node_modules", ".bin");
    fakeGit(installed, "installed");
    const installedSlash = folder("node_modules", ".bin");
    fakeGit(installedSlash, "installed-slash");
    const refused = folder();
    const inRefused = join(refused, "tools");
    mkdirSync(inRefused);
    fakeGit(inRefused, "refused");
    refuseCodeFrom(refused);
    // a relative entry: the folder with a git of its own, named from where the process is
    const relativeDir = folder("rel");
    fakeGit(relativeDir, "relative");
    const relativeEntry = relative(process.cwd(), relativeDir);

    process.env.PATH = [relativeEntry, installed, `${installedSlash}/`, inRefused, good].join(
      delimiter,
    );

    expect(lines(runTrustedGit(good, []), "tag=")).toEqual(["good"]);
  });

  it("keeps a folder that only looks like an installed one, and one beside a refused tree", () => {
    const lookalike = folder("xnode_modules", ".bin");
    fakeGit(lookalike, "lookalike");
    const refused = folder("refused");
    refuseCodeFrom(refused);
    const beside = folder("refused-beside");
    fakeGit(beside, "beside");
    const hidden = join(refused, "..odd");
    mkdirSync(hidden);
    fakeGit(hidden, "hidden");

    process.env.PATH = [hidden, beside].join(delimiter);
    expect(lines(runTrustedGit(beside, []), "tag=")).toEqual(["beside"]);
    process.env.PATH = lookalike;
    expect(lines(runTrustedGit(beside, []), "tag=")).toEqual(["lookalike"]);
    const dotbin = folder("node_modules", ".binx");
    fakeGit(dotbin, "dotbinx");
    process.env.PATH = dotbin;
    expect(lines(runTrustedGit(beside, []), "tag=")).toEqual(["dotbinx"]);
  });

  it("is run with the process's environment less every GIT_ variable, whatever its case, and two of its own", () => {
    const bin = folder();
    fakeGit(bin, "env");
    process.env.PATH = bin;
    process.env.GIT_DIR = "/elsewhere";
    process.env.git_work_tree = "/elsewhere";
    process.env.GIT_OPTIONAL_LOCKS = "1";
    process.env.KEEP_ME = "kept";

    const env = lines(runTrustedGit(folder(), []), "env=");

    expect(env).toContain("KEEP_ME=kept");
    expect(env).toContain("GIT_OPTIONAL_LOCKS=0");
    expect(env).toContain("GIT_TERMINAL_PROMPT=0");
    expect(env).toContain(`PATH=${bin}`);
    expect(env.filter((one) => /^git_(?:dir|work_tree)=/iu.test(one))).toEqual([]);
  });

  it("says nothing of what git wrote to stderr, and hands none to the one who catches its failure", () => {
    const bin = folder();
    fakeGit(bin, "failing", 3);
    process.env.PATH = bin;

    let caught: unknown;
    try {
      runTrustedGit(folder(), []);
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ status: 3, stderr: null });
  });

  it("looks for git.exe and git.cmd on Windows, and for git alone elsewhere", () => {
    const windows = folder();
    fakeGit(windows, "x");
    renameSync(join(windows, "git"), join(windows, "git.cmd"));
    const exe = folder();
    fakeGit(exe, "y");
    renameSync(join(exe, "git"), join(exe, "git.exe"));
    const saved = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.PATH = windows;
      expect(lines(runTrustedGit(folder(), []), "tag=")).toEqual(["x"]);
      process.env.PATH = exe;
      expect(lines(runTrustedGit(folder(), []), "tag=")).toEqual(["y"]);
      Object.defineProperty(process, "platform", { value: "linux" });
      process.env.PATH = exe;
      expect(() => runTrustedGit(folder(), [])).toThrow("git is not installed on a trusted PATH");
      process.env.PATH = windows;
      expect(() => runTrustedGit(folder(), [])).toThrow("git is not installed on a trusted PATH");
    } finally {
      Object.defineProperty(process, "platform", { value: saved });
    }
  });

  it("is the first git that can be run: one that is not executable, or is a folder, is passed over", () => {
    const first = folder();
    fakeGit(first, "locked");
    chmodSync(join(first, "git"), 0o644);
    const second = folder();
    mkdirSync(join(second, "git"));
    const third = folder();
    fakeGit(third, "runnable");
    process.env.PATH = [first, second, third].join(delimiter);

    expect(lines(runTrustedGit(third, []), "tag=")).toEqual(["runnable"]);
  });

  it("never takes a git from the working directory: an empty PATH, or one with nothing trusted left, has none", () => {
    const here = join(process.cwd(), "git");
    if (existsSync(here)) throw new Error("a git in the package folder: not the test's to replace");
    fakeGit(process.cwd(), "in-the-working-directory");
    try {
      for (const path of ["", delimiter, "relative", `relative${delimiter}`, undefined]) {
        if (path === undefined) Reflect.deleteProperty(process.env, "PATH");
        else process.env.PATH = path;

        expect(() => runTrustedGit(folder(), []), String(path)).toThrow(
          "git is not installed on a trusted PATH",
        );
      }
    } finally {
      rmSync(here);
    }
  });

  it("is none where git is not on the PATH, and says so", () => {
    process.env.PATH = folder();

    expect(() => runTrustedGit(folder(), [])).toThrow("git is not installed on a trusted PATH");
    expect(gitListOf(folder())).toBeUndefined();
  });
});

describe("a folder under another", () => {
  it.each([
    ["/a/b", "/a/b", true],
    ["/a/b", "/a/b/c", true],
    ["/a/b", "/a/b/c/d", true],
    ["/a/b", "/a/b/..odd/x", true],
    ["/a/b", "/a", false],
    ["/a/b", "/a/c", false],
    ["/a/b", "/a/bc", false],
    ["/a/b", "/x/y", false],
    ["/a/b", "/", false],
  ])("%s holds %s: %s", (dir, entry, expected) => {
    expect(isUnder(dir, entry)).toBe(expected);
  });
});

describe("the files git lists", () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd,
      stdio: "ignore",
    });
  };
  const repo = (): string => {
    const top = folder();
    git(top, "init", "-q", "-b", "main");
    return top;
  };

  it("are the tracked ones and the untracked ones git does not ignore, and nothing for a folder git does not hold", () => {
    const top = repo();
    writeFileSync(join(top, "tracked.txt"), "a");
    writeFileSync(join(top, ".gitignore"), "ignored.txt\n");
    git(top, "add", "tracked.txt", ".gitignore");
    writeFileSync(join(top, "fresh.txt"), "b");
    writeFileSync(join(top, "ignored.txt"), "c");

    const listed = gitListOf(top);

    expect([...(listed?.all ?? [])].sort()).toEqual([".gitignore", "fresh.txt", "tracked.txt"]);
    expect([...(listed?.tracked ?? [])].sort()).toEqual([".gitignore", "tracked.txt"]);
    expect(listed?.ancestors).toEqual([]);
    expect([...(listed?.trackedAncestors ?? [])]).toEqual([]);
    expect(gitListOf(folder())).toBeUndefined();
  });

  it("name the files directly in each folder above the project, up to the top, tracked or not", () => {
    const top = repo();
    const app = join(top, "mid", "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(top, "top-tracked.txt"), "a");
    writeFileSync(join(top, "top-fresh.txt"), "b");
    writeFileSync(join(top, "mid", "mid-tracked.txt"), "c");
    writeFileSync(join(app, "app.txt"), "d");
    git(top, "add", "top-tracked.txt", "mid/mid-tracked.txt");

    const listed = gitListOf(app);

    expect([...(listed?.ancestors ?? [])].sort()).toEqual([
      "../../top-fresh.txt",
      "../../top-tracked.txt",
      "../mid-tracked.txt",
    ]);
    expect([...(listed?.trackedAncestors ?? [])].sort()).toEqual([
      "../../top-tracked.txt",
      "../mid-tracked.txt",
    ]);
    expect(listed?.all).toEqual(["app.txt"]);
  });

  it("is refused, as a policy that cannot be read, when git cannot list the files", () => {
    const top = repo();
    writeFileSync(join(top, "a.txt"), "a");
    git(top, "add", "a.txt");
    writeFileSync(join(top, ".git", "index"), "not an index");

    expect(() => gitListOf(top)).toThrow(
      expect.objectContaining({
        name: "SurfaceError",
        path: "git ls-files",
        reason: "a list of the project's files that git could not give",
      }),
    );
  });
});

describe("the files of a walk", () => {
  it("are every file and link under the folder, as POSIX paths, never .git or node_modules", () => {
    const dir = folder();
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "node_modules"));
    mkdirSync(join(dir, "a", "node_modules"));
    writeFileSync(join(dir, "top.txt"), "");
    writeFileSync(join(dir, "a", "mid.txt"), "");
    writeFileSync(join(dir, "a", "b", "deep.txt"), "");
    writeFileSync(join(dir, ".git", "HEAD"), "");
    writeFileSync(join(dir, "node_modules", "x.js"), "");
    writeFileSync(join(dir, "a", "node_modules", "y.js"), "");
    // a file named like the folders left out is a file
    writeFileSync(join(dir, "a", ".git-keep"), "");
    symlinkSync(join(dir, "a"), join(dir, "link"));

    expect(walkOf(dir, () => true).sort()).toEqual([
      "a/.git-keep",
      "a/b/deep.txt",
      "a/mid.txt",
      "link",
      "top.txt",
    ]);
  });

  it("does not enter a folder it is told not to, and asks by the folder's path from the top", () => {
    const dir = folder();
    mkdirSync(join(dir, "skip", "in"), { recursive: true });
    mkdirSync(join(dir, "keep"));
    writeFileSync(join(dir, "skip", "in", "x.txt"), "");
    writeFileSync(join(dir, "keep", "y.txt"), "");
    const asked: string[] = [];

    const found = walkOf(dir, (path) => {
      asked.push(path);
      return path !== "skip";
    });

    expect(found).toEqual(["keep/y.txt"]);
    expect(asked.sort()).toEqual(["keep", "skip"]);
  });
});
