/**
 * #1625 AC2 / AC3 — a refactor never leaves a half-edited tree: the workspace's edits reach the disk all or nothing,
 * and a failure at any step puts every file back.
 */
import * as fs from "node:fs";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { applyWorkspace, REAL_OPS, type FileOps } from "../../src/refactor/transaction.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

const writeSpyState: {
  onWrite?: (file: string, options: unknown) => void;
  onChmod?: (file: string, mode: fs.Mode) => void;
} = {};

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    writeFileSync: (
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions,
    ) => {
      if (typeof file === "string") writeSpyState.onWrite?.(file, options);
      actual.writeFileSync(file, data, options);
    },
    chmodSync: (file: fs.PathLike, mode: fs.Mode) => {
      if (typeof file === "string") writeSpyState.onChmod?.(file, mode);
      actual.chmodSync(file, mode);
    },
  };
});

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

/** Throws `value` as it is: an error, or (to check a rollback with one) a value that is none. */
function raise(value: unknown): never {
  throw value;
}

/** File operations that log every call (by project path) and fail the calls `fails` picks, from `REAL_OPS`. */
function loggedOps(
  root: string,
  fails: (op: keyof FileOps, path: string, nth: number) => unknown,
): { ops: FileOps; log: string[] } {
  const log: string[] = [];
  const counts = new Map<string, number>();
  const at = (op: keyof FileOps, file: string): void => {
    const path = file.slice(root.length + 1);
    const nth = (counts.get(op) ?? 0) + 1;
    counts.set(op, nth);
    log.push(`${op} ${path}`);
    const failure = fails(op, path, nth);
    if (failure !== undefined) raise(failure);
  };
  return {
    log,
    ops: {
      write: (file, text, mode) => {
        at("write", file);
        REAL_OPS.write(file, text, mode);
      },
      rename: (from, to) => {
        at("rename", to);
        REAL_OPS.rename(from, to);
      },
      remove: (file) => {
        at("remove", file);
        REAL_OPS.remove(file);
      },
    },
  };
}

/** What a rollback did to the project's own files: the log after the failure, temporary files left out. */
const rollbackOf = (log: readonly string[], failedAt: string): string[] =>
  log.slice(log.indexOf(failedAt) + 1).filter((line) => !line.includes(".agboss-tmp-"));

describe("AC3: a rollback puts back only what it changed, and never hides why it failed", () => {
  it("AC3: a failure at the second rename restores the two steps done (a modified, b deleted) and touches no other file", () => {
    const root = freshRoot("tx-done");
    writeFiles(root, FILES);
    const disk = new Error("disk failed at d.ts");
    const { ops, log } = loggedOps(root, (op, _path, nth) =>
      op === "rename" && nth === 2 ? disk : undefined,
    );

    expect(() => {
      applyWorkspace(edited(root), ops);
    }).toThrow(disk);

    // d.ts was never renamed into place, sub/c.ts never removed, sub/e.ts never made: none of them is written or removed
    expect(rollbackOf(log, "rename d.ts")).toEqual(["write a.ts", "write b.ts"]);
    expect(treeOf(root)).toEqual(FILES);
  });

  it("AC3: an undo that fails does not stop the others; the original error is thrown with the undo's failure on it", () => {
    const root = freshRoot("tx-undo-fails");
    writeFiles(root, FILES);
    const disk = new Error("disk failed at sub/e.ts");
    const stuck = new Error("a.ts cannot be written back");
    const { ops, log } = loggedOps(root, (op, path, nth) => {
      if (op === "rename" && nth === 3) return disk;
      return op === "write" && path === "a.ts" && nth > 3 ? stuck : undefined;
    });

    let thrown: unknown;
    try {
      applyWorkspace(edited(root), ops);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(disk);
    expect(thrown).toMatchObject({ restoreFailures: [stuck] });
    expect((thrown as Error).cause).toBeInstanceOf(AggregateError);
    expect((thrown as Error).cause).toMatchObject({
      errors: [stuck],
      message: "the rollback failed to restore some files",
    });
    // every other step is still put back and every temporary file removed: only a.ts stays as the change left it
    expect(rollbackOf(log, "rename sub/e.ts")).toEqual([
      "write a.ts",
      "write b.ts",
      "remove d.ts",
      "write sub/c.ts",
    ]);
    expect(treeOf(root)).toEqual({ ...FILES, "a.ts": "A2" });
  });

  it("AC3: a temporary file that cannot be removed is reported too, and the rest are removed", () => {
    const root = freshRoot("tx-temp-fails");
    writeFiles(root, FILES);
    const disk = new Error("disk failed at a.ts");
    const stuck = new Error("a temporary file stays");
    const { ops } = loggedOps(root, (op, path, nth) => {
      if (op === "rename") return disk;
      return op === "remove" && path.startsWith("a.ts.agboss-tmp-") && nth === 1
        ? stuck
        : undefined;
    });

    expect(() => {
      applyWorkspace(edited(root), ops);
    }).toThrow(
      expect.objectContaining({ message: disk.message, restoreFailures: [stuck] }) as Error,
    );
    expect(Object.keys(treeOf(root)).filter((path) => path.includes(".agboss-tmp-"))).toHaveLength(
      1,
    );
  });

  it("AC3: an error that has a cause keeps it; one whose rollback went well gets none; a thrown non-error is thrown as it is", () => {
    const root = freshRoot("tx-cause");
    writeFiles(root, FILES);
    const reason = new Error("the reason");
    const withCause = new Error("disk failed", { cause: reason });
    const stuck = new Error("cannot restore");
    const failing = loggedOps(root, (op, _path, nth) => {
      if (op === "rename" && nth === 2) return withCause;
      return op === "write" && nth === 4 ? stuck : undefined;
    });
    let thrown: unknown;
    try {
      applyWorkspace(edited(root), failing.ops);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(withCause);
    expect(withCause.cause).toBe(reason);
    expect(thrown).toMatchObject({ restoreFailures: [stuck] });

    const clean = new Error("disk failed once");
    let cleanThrown: unknown;
    try {
      applyWorkspace(
        edited(root),
        loggedOps(root, (op) => (op === "rename" ? clean : undefined)).ops,
      );
    } catch (error) {
      cleanThrown = error;
    }
    expect(cleanThrown).toBe(clean);
    expect(clean.cause).toBeUndefined();
    expect("restoreFailures" in clean).toBe(false);

    const text = "a thrown string";
    expect(() => {
      applyWorkspace(
        edited(root),
        loggedOps(root, (op, _path, nth) =>
          op === "rename" && nth === 2 ? text : op === "write" && nth === 4 ? stuck : undefined,
        ).ops,
      );
    }).toThrow(text);
  });
});

describe.skipIf(process.platform === "win32")("#998: the permission bits of the files", () => {
  const bitsOf = (file: string): number => statSync(file).mode & 0o777;

  it("a private file is private in its temporary file too; one that exists keeps its own bits", () => {
    const root = freshRoot("tx-mode");
    writeFiles(root, FILES);
    chmodSync(join(root, "a.ts"), 0o640);
    const workspace = new VirtualWorkspace(root);
    workspace.write(".env", "SECRET=1", 0o600);
    workspace.write("a.ts", "A2", 0o600);
    const before: number[] = [];

    applyWorkspace(workspace, {
      ...REAL_OPS,
      rename: (from, to) => {
        before.push(bitsOf(from));
        REAL_OPS.rename(from, to);
      },
    });

    expect(before).toEqual([0o600, 0o640]);
    expect(bitsOf(join(root, ".env"))).toBe(0o600);
    expect(bitsOf(join(root, "a.ts"))).toBe(0o640);
  });

  it("a rollback puts a private file back private", () => {
    const root = freshRoot("tx-mode-back");
    writeFiles(root, { ".env": "SECRET=1", "b.ts": "B" });
    chmodSync(join(root, ".env"), 0o600);
    const workspace = new VirtualWorkspace(root);
    workspace.write(".env", "SECRET=2");
    workspace.write("b.ts", "B2");
    const { ops } = loggedOps(root, (op, _path, nth) =>
      op === "rename" && nth === 2 ? new Error("disk") : undefined,
    );

    expect(() => {
      applyWorkspace(workspace, ops);
    }).toThrow("disk");

    expect(readFileSync(join(root, ".env"), "utf8")).toBe("SECRET=1");
    expect(bitsOf(join(root, ".env"))).toBe(0o600);
  });

  it("writes private files with mode from the first byte and overrides umask via chmod", () => {
    const root = freshRoot("tx-mode-umask");
    const seenModes: unknown[] = [];
    const seenChmods: { readonly file: string; readonly mode: fs.Mode }[] = [];
    writeSpyState.onWrite = (file, options) => {
      if (file.includes(".env.agboss-tmp-")) seenModes.push(options);
    };
    writeSpyState.onChmod = (file, mode) => {
      if (file.includes(".env.agboss-tmp-") || file.includes("shared.txt.agboss-tmp-"))
        seenChmods.push({ file, mode });
    };
    try {
      const workspace = new VirtualWorkspace(root);
      workspace.write(".env", "SECRET=1", 0o600);
      workspace.write("shared.txt", "DATA", 0o660);
      applyWorkspace(workspace);
    } finally {
      writeSpyState.onWrite = undefined;
      writeSpyState.onChmod = undefined;
    }

    expect(seenModes).toEqual([{ mode: 0o600 }]);
    expect(seenChmods).toEqual([
      { file: expect.stringContaining(".env.agboss-tmp-") as string, mode: 0o600 },
      { file: expect.stringContaining("shared.txt.agboss-tmp-") as string, mode: 0o660 },
    ]);
    expect(bitsOf(join(root, ".env"))).toBe(0o600);
    expect(bitsOf(join(root, "shared.txt"))).toBe(0o660);
  });
});
