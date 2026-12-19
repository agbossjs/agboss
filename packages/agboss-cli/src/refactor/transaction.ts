import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * Applies a workspace's edits to the disk all or nothing (#1625): every new text is first written beside its file
 * under a temporary name, then each is renamed into place and each deletion done; the original of every file touched
 * is kept in memory, so a failure at any step puts the tree back as it was (a created file is removed, a modified or
 * deleted one restored) before the error is thrown. A crash between the renames leaves temporary files, never a
 * half-written source file.
 */

/** The file operations the transaction uses; a test swaps one to fail at a chosen step. */
export interface FileOps {
  readonly write: (file: string, text: string) => void;
  readonly rename: (from: string, to: string) => void;
  readonly remove: (file: string) => void;
}

export const REAL_OPS: FileOps = {
  write: (file, text) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  },
  rename: (from, to) => {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
  },
  remove: (file) => {
    rmSync(file, { force: true });
  },
};

const original = (file: string): string | undefined =>
  existsSync(file) ? readFileSync(file, "utf8") : undefined;

/** Writes every edit of `workspace` under `workspace.root`, or none of them. */
export function applyWorkspace(workspace: VirtualWorkspace, ops: FileOps = REAL_OPS): void {
  const { root } = workspace;
  const entries = workspace.entries();
  const originals = new Map(entries.map(([path]) => [path, original(join(root, path))] as const));
  const temps: string[] = [];
  const done: string[] = [];
  const restore = (): void => {
    for (const path of done.reverse()) {
      const was = originals.get(path);
      if (was === undefined) ops.remove(join(root, path));
      else ops.write(join(root, path), was);
    }
    for (const temp of temps) ops.remove(temp);
  };
  try {
    entries.forEach(([path, text], index) => {
      if (text === null) return;
      const temp = `${join(root, path)}.agboss-tmp-${String(process.pid)}-${String(index)}`;
      temps.push(temp);
      ops.write(temp, text);
    });
    entries.forEach(([path, text], index) => {
      const file = join(root, path);
      if (text === null) {
        if (originals.get(path) !== undefined) {
          ops.remove(file);
          done.push(path);
        }
        return;
      }
      done.push(path);
      ops.rename(`${file}.agboss-tmp-${String(process.pid)}-${String(index)}`, file);
    });
  } catch (error) {
    restore();
    throw error;
  }
}
