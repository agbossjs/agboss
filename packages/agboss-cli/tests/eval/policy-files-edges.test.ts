/**
 * #1466 (decision 113, ADR-0038): the files of the policy area as a project in git and one outside it give them — what a tracked file
 * in output or a tracked secret is refused for, what a link or an entry that is no file is refused for, the files above the project,
 * and the order the digests come in.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { policyFilesOf } from "../../src/eval/policy-files.js";

const base = realpathSync(mkdtempSync(join(tmpdir(), "agboss-policy-files-")));
let seq = 0;
const folder = (): string => {
  const dir = join(base, `t${String(seq++)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const put = (root: string, path: string, text = path): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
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

const refusal = (run: () => unknown): { path: string; reason: string } => {
  try {
    run();
  } catch (error) {
    const found = error as { name: string; path: string; reason: string };
    expect(found.name).toBe("SurfaceError");
    return { path: found.path, reason: found.reason };
  }
  throw new Error("accepted");
};

describe("the digests of a project", () => {
  it("are the sha-256 of each file's bytes, by POSIX path, in the order of the paths", () => {
    const root = folder();
    for (const path of ["z.txt", "a.txt", "m/n.txt", "B.txt", "m/a.txt"])
      put(root, path, `<${path}>`);

    const digests = policyFilesOf(root, {});

    expect(Object.keys(digests)).toEqual(["B.txt", "a.txt", "m/a.txt", "m/n.txt", "z.txt"]);
    expect(digests["m/n.txt"]).toBe(sha("<m/n.txt>"));
  });

  it("are the same for a project in git: the tracked and the untracked, not the ignored", () => {
    const top = repo();
    for (const path of ["z.txt", "a.txt", "ignored.txt", ".gitignore"]) put(top, path, `<${path}>`);
    put(top, ".gitignore", "ignored.txt\n");
    git(top, "add", "z.txt", ".gitignore");

    expect(Object.keys(policyFilesOf(top, {}))).toEqual([".gitignore", "a.txt", "z.txt"]);
  });

  it("leave out a tracked file that is gone from the working tree: its absence is the change", () => {
    const top = repo();
    put(top, "gone.txt");
    put(top, "kept.txt");
    git(top, "add", "gone.txt", "kept.txt");
    rmSync(join(top, "gone.txt"));

    expect(Object.keys(policyFilesOf(top, {}))).toEqual(["kept.txt"]);
  });
});

describe("a project in git", () => {
  it("refuses a tracked file in output the area leaves out, naming it, unless policy.include takes it in", () => {
    const top = repo();
    put(top, "dist/a.js");
    put(top, "node_modules/x/y.js");
    put(top, "coverage/c.html");
    git(top, "add", "-f", "dist/a.js", "node_modules/x/y.js", "coverage/c.html");

    expect(refusal(() => policyFilesOf(top, {}))).toEqual({
      path: "coverage/c.html",
      reason: "a tracked file in a folder the policy area leaves out as output",
    });
    const only = repo();
    put(only, "dist/a.js");
    git(only, "add", "-f", "dist/a.js");
    expect(refusal(() => policyFilesOf(only, {})).path).toBe("dist/a.js");
    expect(Object.keys(policyFilesOf(only, { policy: { include: ["dist/**"] } }))).toEqual([
      "dist/a.js",
    ]);
  });

  it("does not refuse an untracked file in output: it is output, and left out", () => {
    const top = repo();
    put(top, "dist/a.js");
    put(top, "keep.txt");

    expect(Object.keys(policyFilesOf(top, {}))).toEqual(["keep.txt"]);
  });

  it("leaves out a file above the project that is gone from the working tree", () => {
    const top = repo();
    put(top, "gone.txt");
    put(top, "kept.txt");
    put(top, "app/own.txt");
    git(top, "add", "gone.txt", "kept.txt");
    rmSync(join(top, "gone.txt"));

    expect(Object.keys(policyFilesOf(join(top, "app"), {}))).toEqual(["own.txt", "../kept.txt"]);
  });

  it("refuses a tracked secrets file, naming it, and leaves an untracked one out", () => {
    const top = repo();
    put(top, ".env.local");
    git(top, "add", "-f", ".env.local");

    expect(refusal(() => policyFilesOf(top, {}))).toEqual({
      path: ".env.local",
      reason: "a secrets file tracked in git",
    });
    const clean = repo();
    put(clean, ".env");
    put(clean, "a.txt");
    expect(Object.keys(policyFilesOf(clean, {}))).toEqual(["a.txt"]);
  });

  it("holds the files directly in each folder above the project, as ../x, and refuses a tracked secret there", () => {
    const top = repo();
    const app = join(top, "app");
    put(top, "top.txt");
    put(top, "zed.txt");
    put(top, "app/own.txt");
    put(top, ".env");
    git(top, "add", "top.txt");

    expect(policyFilesOf(app, {})).toEqual({
      "../top.txt": sha("top.txt"),
      "../zed.txt": sha("zed.txt"),
      "own.txt": sha("app/own.txt"),
    });
    // the project's own files first, then those above it, each in the order of its paths
    expect(Object.keys(policyFilesOf(app, {}))).toEqual(["own.txt", "../top.txt", "../zed.txt"]);

    git(top, "add", "-f", ".env");
    expect(refusal(() => policyFilesOf(app, {}))).toEqual({
      path: "../.env",
      reason: "a secrets file tracked in git",
    });
  });
});

describe("a project outside git", () => {
  it("walks it: no folder of output, no .git, no node_modules, and the folders policy.include asks for", () => {
    const root = folder();
    put(root, "a.txt");
    put(root, "dist/out.js");
    put(root, ".agboss/x.json");
    put(root, "keep/b.txt");

    expect(Object.keys(policyFilesOf(root, {}))).toEqual(["a.txt", "keep/b.txt"]);
    expect(Object.keys(policyFilesOf(root, { policy: { include: ["dist/**"] } }))).toEqual([
      "a.txt",
      "dist/out.js",
      "keep/b.txt",
    ]);
  });
});

describe("the walk of a project outside git", () => {
  it("does not enter a folder of output, so a folder in it that cannot be read is no matter (and is, where policy.include asks for the folder)", () => {
    const root = folder();
    put(root, "a.txt");
    put(root, "dist/b.js");
    const locked = join(root, "dist", "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(Object.keys(policyFilesOf(root, {}))).toEqual(["a.txt"]);
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe("what cannot be digested", () => {
  it("refuses a link in the area, and a path that is no file, naming it", async () => {
    const root = folder();
    put(root, "real.txt");
    symlinkSync(join(root, "real.txt"), join(root, "link.txt"));

    expect(refusal(() => policyFilesOf(root, {}))).toEqual({
      path: "link.txt",
      reason: "a symbolic link in the policy area",
    });

    // a socket is an entry that is neither a file nor a folder nor a link (a short path: a socket's name has a length limit)
    const other = mkdtempSync(join(tmpdir(), "ap-"));
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(join(other, "s"), resolve);
    });
    try {
      expect(refusal(() => policyFilesOf(other, {}))).toEqual({
        path: "s",
        reason: "an entry in the policy area that is not a file",
      });
    } finally {
      server.close();
    }
  });

  it("refuses a file that cannot be read for another reason than being gone", () => {
    const top = repo();
    put(top, "a/b.txt");
    git(top, "add", "a/b.txt");
    // `a` is a folder in the index and a file now: the path under it cannot be read
    rmSync(join(top, "a"), { recursive: true });
    writeFileSync(join(top, "a"), "now a file");

    expect(refusal(() => policyFilesOf(top, {}))).toEqual({
      path: "a/b.txt",
      reason: "a file that cannot be read",
    });
  });
});
