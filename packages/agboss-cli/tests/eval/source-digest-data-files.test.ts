import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dataFileOf, fileLine } from "../../src/eval/source-digest/data-files.js";
import type { SourceProblem } from "../../src/eval/source-digest/types.js";

/**
 * #1467: a data file a digest names is read as bytes — and refused when it is a link, a directory, outside the project, or in a
 * folder that is a link to another place. Each refusal says why, once, in its own words.
 */

const base = realpathSync(mkdtempSync(join(tmpdir(), "agboss-1467-data-")));
const root = join(base, "root");
const real = join(base, "real");
const outside = join(base, "outside");
for (const dir of [root, real, outside]) mkdirSync(dir);
writeFileSync(join(root, "file.txt"), "hello");
mkdirSync(join(root, "folder"));
writeFileSync(join(outside, "secret.txt"), "secret");
writeFileSync(join(real, "inside.txt"), "inside");
symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
symlinkSync(outside, join(root, "linked-folder"));
symlinkSync(real, join(base, "link-root"));
writeFileSync(join(root, "closed.txt"), "closed");
chmodSync(join(root, "closed.txt"), 0o000);

const runOf = (projectRoot: string, realRoot: string = projectRoot) => ({
  project: { root: projectRoot },
  realRoot,
  problems: [] as SourceProblem[],
});

describe("dataFileOf", () => {
  const run = runOf(root);
  it("reads a file as its bytes", () => {
    const found = dataFileOf(run, join(root, "file.txt"));
    expect(found.kind).toBe("file");
    expect(found.kind === "file" ? found.bytes.toString() : "").toBe("hello");
  });
  it("says a file that is not there is absent", () => {
    expect(dataFileOf(run, join(root, "none.txt"))).toEqual({ kind: "absent" });
  });
  it.each([
    ["a link", join(root, "link.txt"), "is a symbolic link"],
    ["a directory", join(root, "folder"), "is not a regular file"],
    ["the root itself", root, "is not a regular file"],
    ["a file beside the root", join(outside, "secret.txt"), "is outside the project"],
    ["a file above the root", join(root, "..", "outside", "secret.txt"), "is outside the project"],
    [
      "a file in a folder that is a link",
      join(root, "linked-folder", "secret.txt"),
      "is outside the project",
    ],
    ["an absent file outside the root", join(outside, "none.txt"), "is outside the project"],
  ])("refuses %s", (_name, path, reason) => {
    expect(dataFileOf(run, path)).toEqual({ kind: "unsafe", reason });
  });
  it.skipIf(process.getuid?.() === 0)(
    "refuses a file that cannot be read, as another thing than absent",
    () => {
      expect(dataFileOf(run, join(root, "closed.txt"))).toEqual({
        kind: "unsafe",
        reason: "cannot be read",
      });
    },
  );
  it("takes a path under the real root as inside, though the project is opened by a link", () => {
    const linked = runOf(join(base, "link-root"), real);
    expect(dataFileOf(linked, join(real, "inside.txt")).kind).toBe("file");
    expect(dataFileOf(linked, join(base, "link-root", "inside.txt")).kind).toBe("file");
    expect(dataFileOf(linked, join(outside, "secret.txt"))).toEqual({
      kind: "unsafe",
      reason: "is outside the project",
    });
  });
});

describe("fileLine", () => {
  it("is the label and the sha-256 of the bytes, `absent` for a file that is not there", () => {
    const run = runOf(root);
    expect(fileLine(run, "suite.ts", "cassette", join(root, "file.txt"))).toBe(
      `cassette:${createHash("sha256").update("hello").digest("hex")}`,
    );
    expect(fileLine(run, "suite.ts", "cassette", join(root, "none.txt"))).toBe("cassette:absent");
    expect(run.problems).toEqual([]);
  });
  it("is `unsafe` for a file it refuses, and says why, once", () => {
    const run = runOf(root);
    expect(fileLine(run, "suite.ts", "prompt:a", join(root, "link.txt"))).toBe("prompt:a:unsafe");
    expect(fileLine(run, "suite.ts", "prompt:a", join(root, "link.txt"))).toBe("prompt:a:unsafe");
    expect(run.problems).toEqual([
      {
        file: "suite.ts",
        message: "prompt:a is a symbolic link: it is not read, so it cannot be digested",
      },
    ]);
  });
});
