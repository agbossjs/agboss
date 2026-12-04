import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { SurfaceKind, type Surface } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { dataFileOf, fileLine } from "../../src/eval/source-digest/data-files.js";
import {
  isSourced,
  problemsText,
  signedSourceOf,
  withSourceDigests,
} from "../../src/eval/source-digest/sourced.js";
import {
  problemOf,
  sourceDigestOf,
  type Run,
  type StaticDigests,
} from "../../src/eval/source-digest/types.js";
import { noteUnvouched, unvouchedOf } from "../../src/eval/source-digest/unvouched.js";

/** The small pieces of the source digest, one by one (#1467): what each says, with the exact words of a refusal. */

const surface = (kind: SurfaceKind, itemId: string, sourceDigest?: string): Surface =>
  ({
    kind,
    itemId,
    hash: "h",
    parts: {},
    ...(sourceDigest === undefined ? {} : { sourceDigest }),
  }) as Surface;

describe("which items have a source digest", () => {
  it("a case, a suite's policy and a judge; no other kind", () => {
    expect(
      Object.values(SurfaceKind)
        .filter((kind) => isSourced(kind))
        .sort(),
    ).toEqual(["case", "judge", "suite-policy"]);
    expect(isSourced("nothing")).toBe(false);
  });
});

describe("the digests put on the surfaces", () => {
  const digests: StaticDigests = {
    items: new Map([
      ["case:s/a", "d1"],
      ["suite-policy:s", "d2"],
      ["judge:j", "d3"],
      ["project-policy", "dx"],
    ]),
    dynamicSuites: new Map([["dyn", "d4"]]),
    problems: [],
  };

  it("each sourced surface has its digest, another surface and one the analyzer knows nothing of are as they were", () => {
    const given = [
      surface(SurfaceKind.Case, "case:s/a"),
      surface(SurfaceKind.SuitePolicy, "suite-policy:s"),
      surface(SurfaceKind.Judge, "judge:j"),
      surface(SurfaceKind.ProjectPolicy, "project-policy"),
      surface(SurfaceKind.Case, "case:s/unknown"),
      surface(SurfaceKind.Case, "case:dyn/any"),
    ];
    const out = withSourceDigests(given, digests);
    expect(out.map((one) => one.sourceDigest)).toEqual([
      "d1",
      "d2",
      "d3",
      undefined,
      undefined,
      "d4",
    ]);
    expect(out[3]).toBe(given[3]);
    expect(out[4]).toBe(given[4]);
    expect(out[0]).toEqual({ ...given[0], sourceDigest: "d1" });
  });

  it("the digest of an item is its own; a case of a suite whose cases are not written out has the suite's", () => {
    expect(sourceDigestOf(digests, "case:s/a")).toBe("d1");
    expect(sourceDigestOf(digests, "case:dyn/c")).toBe("d4");
    expect(sourceDigestOf(digests, "case:other/c")).toBeUndefined();
    expect(sourceDigestOf(digests, "judge:nobody")).toBeUndefined();
    expect(sourceDigestOf(digests, "dyn")).toBeUndefined();
    expect(sourceDigestOf(digests, "suite-policy:dyn")).toBeUndefined();
  });

  it("the problems, in one text", () => {
    expect(problemsText([])).toBe("");
    expect(
      problemsText([
        { file: "a.ts", message: "one" },
        { file: "b.ts", message: "two" },
      ]),
    ).toBe("a.ts: one; b.ts: two");
  });
});

describe("the digest a signature carries", () => {
  it("none for an item with none to bind; the digest of one that has it", () => {
    expect(signedSourceOf(surface(SurfaceKind.ProjectPolicy, "project-policy"), [])).toEqual({});
    expect(signedSourceOf(surface(SurfaceKind.Case, "case:s/a", "d1"), [])).toEqual({
      sourceDigest: "d1",
    });
  });

  it("a sourced item with none is refused, with what the analyzer said", () => {
    const refuse = (problems: { file: string; message: string }[]): CliError => {
      try {
        signedSourceOf(surface(SurfaceKind.Judge, "judge:j"), problems);
      } catch (error) {
        if (error instanceof CliError) return error;
      }
      throw new Error("not refused");
    };
    const none = refuse([]);
    expect(none.kind).toBe("language");
    expect(none.code).toBe("eval.source-digest-incomplete");
    expect(none.message).toBe(
      "judge:j has no source digest, so it is not signed: the analyzer found no such item in the project's suite files",
    );
    expect(refuse([{ file: "f.ts", message: "m" }]).message).toBe(
      "judge:j has no source digest, so it is not signed: f.ts: m",
    );
  });
});

const runOf = (root: string): Run =>
  ({ project: { root }, realRoot: realpathSync(root), problems: [] }) as unknown as Run;

describe("a problem is told once", () => {
  it("the same file and message are one; a different file or message is another", () => {
    const run = runOf(tmpdir());
    problemOf(run, "a.ts", "m");
    problemOf(run, "a.ts", "m");
    problemOf(run, "b.ts", "m");
    problemOf(run, "a.ts", "n");
    expect(run.problems).toEqual([
      { file: "a.ts", message: "m" },
      { file: "b.ts", message: "m" },
      { file: "a.ts", message: "n" },
    ]);
  });
});

describe("the data files a digest reads", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-1467-data-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "agboss-1467-outside-")));
  writeFileSync(join(root, "a.txt"), "abc");
  mkdirSync(join(root, "dir"));
  writeFileSync(join(outside, "o.txt"), "o");
  symlinkSync(join(outside, "o.txt"), join(root, "link.txt"));
  const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

  it("a regular file inside is its bytes; one that is not there is absent", () => {
    const run = runOf(root);
    const found = dataFileOf(run, join(root, "a.txt"));
    expect(found.kind).toBe("file");
    expect(found.kind === "file" && found.bytes.toString()).toBe("abc");
    expect(dataFileOf(run, join(root, "none.txt"))).toEqual({ kind: "absent" });
  });

  it("a link, a folder, a path outside and a file that cannot be read are each unsafe, with their words", () => {
    const run = runOf(root);
    expect(dataFileOf(run, join(root, "link.txt"))).toEqual({
      kind: "unsafe",
      reason: "is a symbolic link",
    });
    expect(dataFileOf(run, join(root, "dir"))).toEqual({
      kind: "unsafe",
      reason: "is not a regular file",
    });
    expect(dataFileOf(run, join(outside, "o.txt"))).toEqual({
      kind: "unsafe",
      reason: "is outside the project",
    });
    expect(dataFileOf(run, join(root, "a.txt", "below"))).toEqual({
      kind: "unsafe",
      reason: "cannot be read",
    });
  });

  it("the folder itself is inside; a sibling whose name starts with it is not", () => {
    const run = runOf(root);
    expect(dataFileOf(run, root)).toEqual({ kind: "unsafe", reason: "is not a regular file" });
    expect(dataFileOf(run, `${root}-sibling/x`)).toEqual({
      kind: "unsafe",
      reason: "is outside the project",
    });
  });

  it("the line of a file is its label and sha256, absent where it is not there; an unsafe one is a problem", () => {
    const run = runOf(root);
    expect(fileLine(run, "f.ts", "cassette", join(root, "a.txt"))).toBe(`cassette:${sha("abc")}`);
    expect(fileLine(run, "f.ts", "cassette", join(root, "none"))).toBe("cassette:absent");
    expect(run.problems).toEqual([]);
    expect(fileLine(run, "f.ts", "prompt:x", join(root, "link.txt"))).toBe("prompt:x:unsafe");
    expect(run.problems).toEqual([
      {
        file: "f.ts",
        message: "prompt:x is a symbolic link: it is not read, so it cannot be digested",
      },
    ]);
  });
});

describe("what a closure reaches that no text holds", () => {
  const external = (...externals: string[]) => unvouchedOf({ reasons: [], externals });

  it("the reasons of the walk come first, then each external that reads outside, in the words of the digest", () => {
    expect(unvouchedOf({ reasons: ["r1", "r2"], externals: ["fs#readFile", "path#join"] })).toEqual(
      [
        "r1",
        "r2",
        "ambient-io: the code reaches fs#readFile, which reads a file or the network: what it reads is not in the digest",
      ],
    );
  });

  it.each([
    "fs#a",
    "fs/promises#a",
    "http#a",
    "net#a",
    "child_process#a",
    "node:made-up#a",
    "undici#a",
    "axios#a",
    "got#a",
    "node-fetch#a",
    "ky#a",
    "superagent#a",
    "ws#a",
    "global#fetch",
    "sqlite#a",
    "test#a",
    "worker_threads#a",
    "vm#a",
    "module#a",
  ])("%s is refused", (line) => {
    expect(external(line)).toHaveLength(1);
  });

  it.each([
    "path#join",
    "path/posix#join",
    "path/win32#join",
    "url#fileURLToPath",
    "util#inspect",
    "assert#ok",
    "assert/strict#ok",
    "events#EventEmitter",
    "buffer#Buffer",
    "string_decoder#StringDecoder",
    "querystring#parse",
    "punycode#encode",
    "crypto#createHash",
    "timers#setTimeout",
    "timers/promises#setTimeout",
    "zod#z",
    "@agboss/core#Agent",
  ])("%s is let through", (line) => {
    expect(external(line)).toEqual([]);
  });

  it("is noted as a problem of a file, named by its item, and told once", () => {
    const run = runOf(tmpdir());
    noteUnvouched(run, "a.ts", "item", { reasons: ["r"], externals: ["fs#a"] });
    noteUnvouched(run, "a.ts", "item", { reasons: ["r"], externals: ["fs#a"] });
    expect(run.problems.map((one) => [one.file, one.message])).toEqual([
      ["a.ts", "item: r"],
      [
        "a.ts",
        "item: ambient-io: the code reaches fs#a, which reads a file or the network: what it reads is not in the digest",
      ],
    ]);
  });
});
