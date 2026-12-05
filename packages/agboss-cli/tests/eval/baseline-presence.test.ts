/** #1467 / #1466 decisions 39, 93 — whether the project has a baseline, on disk or on the base branch, and what the base ledger held. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { baseRefOf, hasBaselineOf, textAtRef } from "../../src/eval/baseline-presence.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });

/** A repository whose first commit (`base`) holds `files`; the working tree then differs by `after`. */
function repo(files: Record<string, string>, after: (dir: string) => void = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), "agboss-baseline-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "base");
  after(dir);
  return dir;
}

const contextOf = (cwd: string, values: Record<string, unknown> = {}): CommandContext =>
  ({ values, io: { cwd } }) as never;

describe("hasBaselineOf", () => {
  it("is true for a baseline file on disk in the default directory, false for none", () => {
    const none = repo({ "a.txt": "x" });
    const there = repo({ "eval-suites/baselines/desk.baseline.json": "{}" });
    expect(hasBaselineOf(contextOf(none), undefined)).toBe(false);
    expect(hasBaselineOf(contextOf(there), undefined)).toBe(true);
  });

  it("reads --baseline-dir, and only a file named .baseline.json counts", () => {
    const dir = repo({
      "base/desk.baseline.json": "{}",
      "eval-suites/baselines/notes.txt": "x",
    });
    expect(hasBaselineOf(contextOf(dir, { "baseline-dir": "base" }), undefined)).toBe(true);
    expect(hasBaselineOf(contextOf(dir), undefined)).toBe(false);
  });

  it("finds a baseline on the base branch whose name git would quote (non-ASCII, backslash)", () => {
    for (const name of ["désk.baseline.json", "back\\slash.baseline.json"]) {
      const dir = repo({ [`eval-suites/baselines/${name}`]: "{}" }, (at) => {
        rmSync(join(at, "eval-suites"), { recursive: true });
      });
      expect(hasBaselineOf(contextOf(dir), undefined)).toBe(false);
      expect(hasBaselineOf(contextOf(dir), "base")).toBe(true);
    }
  });

  it("finds a baseline the base branch has and the working tree lost", () => {
    const dir = repo({ "eval-suites/baselines/desk.baseline.json": "{}" }, (at) => {
      rmSync(join(at, "eval-suites"), { recursive: true });
    });
    expect(hasBaselineOf(contextOf(dir), undefined)).toBe(false);
    expect(hasBaselineOf(contextOf(dir), "base")).toBe(true);
  });

  it("is false for a ref that has none, and for a ref git cannot read", () => {
    const dir = repo({ "a.txt": "x" });
    expect(hasBaselineOf(contextOf(dir), "base")).toBe(false);
    expect(hasBaselineOf(contextOf(dir), "no-such-ref")).toBe(false);
  });
});

describe("baseRefOf", () => {
  it("is none without --base, and the ref when it is a commit", () => {
    const dir = repo({ "a.txt": "x" });
    expect(baseRefOf(contextOf(dir), "gate check")).toBeUndefined();
    expect(baseRefOf(contextOf(dir, { base: "" }), "gate check")).toBeUndefined();
    expect(baseRefOf(contextOf(dir, { base: "base" }), "gate check")).toBe("base");
  });

  it("a ref that is no commit here is a usage error naming it", () => {
    const dir = repo({ "a.txt": "x" });
    expect(() => baseRefOf(contextOf(dir, { base: "nope" }), "gate check")).toThrow(
      /option --base: no commit "nope" here/,
    );
    try {
      baseRefOf(contextOf(dir, { base: "nope" }), "gate check");
    } catch (error) {
      expect(error).toMatchObject({ code: "usage.option-value" });
    }
  });
});

describe("textAtRef", () => {
  it("is the file as the ref has it, found relative to the folder git runs in", () => {
    const dir = repo({ "eval/approvals.jsonl": '{"batchId":"b1"}\n' }, (at) => {
      writeFileSync(join(at, "eval", "approvals.jsonl"), "");
    });
    expect(textAtRef(dir, "base", join(dir, "eval", "approvals.jsonl"))).toBe('{"batchId":"b1"}\n');
  });

  it("reads a name with a backslash as the path git keeps, folder by folder", () => {
    const dir = repo({ "x/y.txt": "inner" });
    expect(textAtRef(dir, "base", join(dir, "x\\y.txt"))).toBe("inner");
  });

  it("is none where the ref has no such file", () => {
    const dir = repo({ "a.txt": "x" });
    expect(textAtRef(dir, "base", join(dir, "eval", "approvals.jsonl"))).toBeUndefined();
  });
});
