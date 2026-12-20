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
  existsSync(file) ? readFileSync(file).toString() : undefined;

/** Writes every edit of `workspace` under `workspace.root`, or none of them. */
export function applyWorkspace(workspace: VirtualWorkspace, ops: FileOps = REAL_OPS): void {
  const steps = workspace.entries().map(([path, text], index) => {
    const file = join(workspace.root, path);
    return {
      file,
      text,
      temp: `${file}.agboss-tmp-${String(process.pid)}-${String(index)}`,
      was: original(file),
    };
  });
  try {
    for (const step of steps) if (step.text !== null) ops.write(step.temp, step.text);
    for (const step of steps) {
      if (step.text === null) ops.remove(step.file);
      else ops.rename(step.temp, step.file);
    }
  } catch (error) {
    // every file is put back as it was (one never touched is written as it is), then the temporary ones go
    for (const step of steps) {
      if (step.was === undefined) ops.remove(step.file);
      else ops.write(step.file, step.was);
    }
    for (const step of steps) ops.remove(step.temp);
    throw error;
  }
}
