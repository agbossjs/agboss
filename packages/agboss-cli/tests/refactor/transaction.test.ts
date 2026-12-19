/**
 * #1625 AC2 / AC3 — a refactor never leaves a half-edited tree: the workspace's edits reach the disk all or nothing,
 * and a failure at any step puts every file back.
 */
import { existsSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { applyWorkspace, REAL_OPS, type FileOps } from "../../src/refactor/transaction.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const FILES = { "a.ts": "A", "b.ts": "B", "sub/c.ts": "C" };

const treeOf = (root: string, dir = ""): Record<string, string> =>
  Object.fromEntries(
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? Object.entries(treeOf(root, join(dir, entry.name)))
        : [[join(dir, entry.name), readFileSync(join(root, dir, entry.name), "utf8")]],
    ),
  );

/** A workspace that modifies a, deletes b, creates d and moves c. */
function edited(root: string): VirtualWorkspace {
  const workspace = new VirtualWorkspace(root);
  workspace.write("a.ts", "A2");
  workspace.delete("b.ts");
  workspace.write("d.ts", "D");
  workspace.move("sub/c.ts", "sub/e.ts", "C2");
  return workspace;
}

describe("AC2/AC3: the virtual workspace", () => {
  it("AC2: edits are in memory: reads see them, the disk does not, changes() lists created, modified and deleted", () => {
    const root = freshRoot("ws");
    writeFiles(root, FILES);

    const workspace = edited(root);

    expect(workspace.read("a.ts")).toBe("A2");
    expect(workspace.read("b.ts")).toBeUndefined();
    expect(workspace.exists("sub/e.ts")).toBe(true);
    expect(treeOf(root)).toEqual(FILES);
    expect(workspace.changes()).toEqual({
      created: ["d.ts", "sub/e.ts"],
      modified: ["a.ts"],
      deleted: ["b.ts", "sub/c.ts"],
    });
  });
});

describe("AC2/AC3: applyWorkspace is all or nothing", () => {
  it("AC2: success writes every edit and leaves no temporary file", () => {
    const root = freshRoot("tx-ok");
    writeFiles(root, FILES);

    applyWorkspace(edited(root));

    expect(treeOf(root)).toEqual({ "a.ts": "A2", "d.ts": "D", "sub/e.ts": "C2" });
  });

  it.each([
    ["the write of a temporary file", 3, "write"],
    ["the first rename", 1, "rename"],
    ["the last rename", 3, "rename"],
    ["a deletion", 1, "remove"],
  ] as const)(
    "AC3: a failure in %s restores every file and leaves no temporary file",
    (_label, nth, op) => {
      const root = freshRoot("tx-fail");
      writeFiles(root, FILES);
      let seen = 0;
      const tick = (name: typeof op): void => {
        if (name === op && (seen += 1) === nth) throw new Error(`disk failed in ${name}`);
      };
      const ops: FileOps = {
        write: (file, text) => {
          tick("write");
          REAL_OPS.write(file, text);
        },
        rename: (from, to) => {
          tick("rename");
          REAL_OPS.rename(from, to);
        },
        remove: (file) => {
          tick("remove");
          REAL_OPS.remove(file);
        },
      };

      expect(() => {
        applyWorkspace(edited(root), ops);
      }).toThrowError("disk failed");

      expect(treeOf(root)).toEqual(FILES);
      expect(existsSync(join(root, "d.ts"))).toBe(false);
    },
  );
});

describe("AC2/AC3: no path leaves the project", () => {
  it("AC3: a write or a delete outside the root, by .., an absolute path or a symlink, is refused and nothing is written", () => {
    const root = freshRoot("ws-out");
    const outside = freshRoot("ws-outside");
    writeFiles(root, FILES);
    writeFiles(outside, { "victim.ts": "V" });
    symlinkSync(outside, join(root, "link"));
    const workspace = new VirtualWorkspace(root);

    for (const path of [
      "../x.ts",
      "sub/../../x.ts",
      join(outside, "victim.ts"),
      "link/victim.ts",
      "link/new.ts",
    ]) {
      expect(() => {
        workspace.delete(path);
      }, path).toThrowError(expect.objectContaining({ code: "refactor.path-outside" }));
      expect(() => {
        workspace.write(path, "x");
      }, path).toThrowError(expect.objectContaining({ code: "refactor.path-outside" }));
    }

    expect(workspace.entries()).toEqual([]);
    expect(treeOf(outside)).toEqual({ "victim.ts": "V" });
  });

  it("AC3: a path inside the root, new or old, is accepted", () => {
    const root = freshRoot("ws-in");
    writeFiles(root, FILES);
    const workspace = new VirtualWorkspace(root);

    workspace.write("sub/deeper/new.ts", "x");
    workspace.delete("a.ts");

    expect(workspace.entries()).toHaveLength(2);
  });
});
