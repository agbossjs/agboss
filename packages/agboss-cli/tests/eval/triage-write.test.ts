/** Where a triage may write (#1558): only under the project's intent changes, whatever a run file says. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  requireIntentPath,
  requireWorkflowFolder,
  writeIntentFiles,
} from "../../src/eval/triage-write.js";

const IN = "eval-suites/intent-changes/refund-workflow/a.intent.yaml";
const codeOf = (action: () => unknown): string | undefined => {
  try {
    action();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};
const fresh = () => ({
  root: mkdtempSync(join(tmpdir(), "agboss-triage-root-")),
  outside: mkdtempSync(join(tmpdir(), "agboss-triage-out-")),
});

describe("a workflow name is a folder name", () => {
  it.each([
    "../../.github/workflows/x",
    "/etc",
    "a/b",
    "a\\b",
    "..",
    ".",
    "",
    "A",
    "a b",
    "a".repeat(129),
    ".hidden",
    "-a",
  ])("refuses %j", (name) => {
    expect(
      codeOf(() => {
        requireWorkflowFolder(name);
      }),
    ).toBe("eval.triage-path-refused");
  });
  it.each(["refund-workflow", "a", "x1-y2", "a".repeat(128)])("accepts %j", (name) => {
    expect(
      codeOf(() => {
        requireWorkflowFolder(name);
      }),
    ).toBeUndefined();
  });
});

describe("a path under the intent changes", () => {
  it("is refused when it climbs out, is absolute, is the folder itself or lies beside it", () => {
    const { root, outside } = fresh();
    for (const path of [
      "eval-suites/intent-changes/../../gates.yaml",
      "eval-suites/intent-changes/x/../../../.git/config",
      join(outside, "a.yaml"),
      "eval-suites/intent-changes",
      "eval-suites/other/a.yaml",
      "gates.yaml",
      "eval/approvals.jsonl",
    ])
      expect(
        codeOf(() => requireIntentPath(root, path)),
        path,
      ).toBe("eval.triage-path-refused");
    expect(codeOf(() => requireIntentPath(root, IN))).toBeUndefined();
  });

  it("is refused through a symbolic link out of the project, a folder's or the file's own", () => {
    const { root, outside } = fresh();
    mkdirSync(join(root, "eval-suites"), { recursive: true });
    symlinkSync(outside, join(root, "eval-suites", "intent-changes"));
    expect(codeOf(() => requireIntentPath(root, IN))).toBe("eval.triage-path-refused");
    const other = fresh();
    mkdirSync(join(other.root, "eval-suites", "intent-changes", "refund-workflow"), {
      recursive: true,
    });
    writeFileSync(join(other.outside, "target.yaml"), "x");
    symlinkSync(join(other.outside, "target.yaml"), join(other.root, IN));
    expect(codeOf(() => requireIntentPath(other.root, IN))).toBe("eval.triage-path-refused");
    const up = fresh();
    symlinkSync(up.outside, join(up.root, "eval-suites"));
    expect(codeOf(() => requireIntentPath(up.root, IN))).toBe("eval.triage-path-refused");
  });
});

describe("writing the drafts", () => {
  it("writes under the intent changes, folders made", () => {
    const { root } = fresh();
    writeIntentFiles(root, [{ path: IN, text: "id: a\n" }]);
    expect(readFileSync(join(root, IN), "utf8")).toBe("id: a\n");
  });

  it("writes none when one is refused, and nothing outside", () => {
    const { root, outside } = fresh();
    const bad = "eval-suites/intent-changes/../../../escape.yaml";
    expect(
      codeOf(() => {
        writeIntentFiles(root, [
          { path: IN, text: "a" },
          { path: bad, text: "b" },
        ]);
      }),
    ).toBe("eval.triage-path-refused");
    expect(existsSync(join(root, IN))).toBe(false);
    expect(existsSync(join(outside, "escape.yaml"))).toBe(false);
  });
});
