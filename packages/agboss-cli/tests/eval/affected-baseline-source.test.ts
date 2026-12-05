/**
 * #863, #1467: the baseline `--affected` reads — on disk or as a git ref has it — and what it says when it cannot be
 * read: where, in whose words, and whether the working tree differs from the ref.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { baselineSourceOf } from "../../src/eval/affected-baseline.js";
import { baselineOf, caseOf, sectionOf } from "./baseline-fixtures.js";

const FILE = join("eval-suites", "baselines", "s.baseline.json");
const TEXT = JSON.stringify(baselineOf({ core: sectionOf([caseOf("a")]) }));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
const context = (cwd: string, values: Record<string, unknown> = {}): CommandContext =>
  asFixture<CommandContext>({ values, io: { cwd } });
const write = (dir: string, file: string, text: string): void => {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
};
/** a repository whose commit `base` holds `files`; the working tree then holds `after` */
function repo(files: Record<string, string>, after: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "agboss-affected-baseline-"));
  git(dir, "init", "-q", "-b", "main");
  write(dir, "README", "x");
  for (const [file, text] of Object.entries(files)) write(dir, file, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "base");
  for (const [file, text] of Object.entries(after)) write(dir, file, text);
  return dir;
}
const plain = (): string => mkdtempSync(join(tmpdir(), "agboss-affected-plain-"));

describe("the baseline in the working tree", () => {
  it("is none, with the tier, where the suite has no file; the file is the suite's own, the profile in the name", () => {
    const dir = plain();

    expect(baselineSourceOf(context(dir), "s", EvalTier.Core, undefined)).toEqual({
      file: FILE,
      standing: { kind: "none", tier: "core" },
    });
    expect(
      baselineSourceOf(
        context(dir, { "baseline-dir": "b", profile: "ci" }),
        "s",
        EvalTier.Full,
        "",
      ),
    ).toEqual({
      file: join("b", "s.ci.baseline.json"),
      standing: { kind: "none", tier: "full" },
    });
  });

  it("is the tier's section when the file has it, none when the other tier is all it has", () => {
    const dir = plain();
    write(dir, FILE, TEXT);

    const core = baselineSourceOf(context(dir), "s", EvalTier.Core, undefined);
    const full = baselineSourceOf(context(dir), "s", EvalTier.Full, undefined);

    expect(core.standing.kind).toBe("found");
    expect(core.ref).toBeUndefined();
    expect(core).not.toHaveProperty("isModifiedSinceRef");
    expect(full.standing).toEqual({ kind: "none", tier: "full" });
  });

  it.each([
    ["not JSON", "{ nope", "not JSON"],
    ["a JSON that is not a baseline", '{"kind":"agboss.eval-run"}', "not an agboss.eval-baseline"],
    ["JSON null", "null", "not an agboss.eval-baseline"],
    ["a number", "7", "not an agboss.eval-baseline"],
  ])("is unreadable for %s, and says so", (_name, text, message) => {
    const dir = plain();
    write(dir, FILE, text);

    expect(baselineSourceOf(context(dir), "s", EvalTier.Core, undefined).standing).toEqual({
      kind: "unreadable",
      message,
    });
  });

  it("is unreadable for a baseline with a field wrong, naming the path of the first one", () => {
    const dir = plain();
    const broken = { ...JSON.parse(TEXT), suite: 7 };
    write(dir, FILE, JSON.stringify(broken));

    const { standing } = baselineSourceOf(context(dir), "s", EvalTier.Core, undefined);

    expect(standing).toMatchObject({ kind: "unreadable" });
    expect(standing.kind === "unreadable" && standing.message).toMatch(/^suite: .+/u);
  });
});

describe("a baseline with several fields wrong", () => {
  it("names each, by its path, in the order the reader found them, with a semicolon between", () => {
    const dir = plain();
    write(dir, FILE, JSON.stringify({ ...JSON.parse(TEXT), suite: 7, application: 8 }));

    const { standing } = baselineSourceOf(context(dir), "s", EvalTier.Core, undefined);

    expect(standing.kind === "unreadable" && standing.message).toMatch(
      /^suite: .+; application: .+$/u,
    );
  });
});

describe("the baseline at a ref", () => {
  it("needs a git repository, and a commit the repository has: usage errors of eval run, in their words", () => {
    expect(() => baselineSourceOf(context(plain()), "s", EvalTier.Core, "base")).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "usage.option-value",
        message: "option --affected <base-ref> needs a git repository — see agboss help eval run",
      }),
    );
    expect(() => baselineSourceOf(context(repo({})), "s", EvalTier.Core, "nope")).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "usage.option-value",
        message:
          'option --affected: no commit "nope" in this repository — see agboss help eval run',
      }),
    );
  });

  it("names the ref, reads the section the ref has, and finds the working tree the same", () => {
    const dir = repo({ [FILE]: TEXT });

    const source = baselineSourceOf(context(dir), "s", EvalTier.Core, "base");

    expect(source).toMatchObject({ file: FILE, ref: "base", isModifiedSinceRef: false });
    expect(source.standing.kind).toBe("found");
  });

  it("is none where the ref has no file, and modified when the working tree has one", () => {
    const without = repo({});
    const added = repo({}, { [FILE]: TEXT });

    expect(baselineSourceOf(context(without), "s", EvalTier.Core, "base")).toEqual({
      file: FILE,
      ref: "base",
      standing: { kind: "none", tier: "core" },
      isModifiedSinceRef: false,
    });
    expect(baselineSourceOf(context(added), "s", EvalTier.Core, "base")).toMatchObject({
      standing: { kind: "none", tier: "core" },
      isModifiedSinceRef: true,
    });
  });

  it("is modified when the working tree holds another file than the ref's, or none", () => {
    const changed = repo({ [FILE]: TEXT }, { [FILE]: `${TEXT}\n` });
    const removed = repo({ [FILE]: TEXT });
    execFileSync("rm", [join(removed, FILE)]);

    expect(baselineSourceOf(context(changed), "s", EvalTier.Core, "base").isModifiedSinceRef).toBe(
      true,
    );
    expect(baselineSourceOf(context(removed), "s", EvalTier.Core, "base").isModifiedSinceRef).toBe(
      true,
    );
  });

  it("reads the file as the ref has it, from a folder below the top of the repository", () => {
    const dir = repo({ [join("app", FILE)]: TEXT });

    const source = baselineSourceOf(context(join(dir, "app")), "s", EvalTier.Core, "base");

    expect(source.standing.kind).toBe("found");
    expect(source.isModifiedSinceRef).toBe(false);
  });
});
