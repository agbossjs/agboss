import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { refuseSymlink } from "./safe-fs.js";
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
  const steps: readonly Step[] = workspace.entries().map(([path, text], index) => {
    const file = join(workspace.root, path);
    refuseSymlink(workspace.root, file);
    return {
      file,
      text,
      temp: `${file}.agboss-tmp-${String(process.pid)}-${String(index)}`,
      was: original(file),
    };
  });
  // how many steps were renamed or removed into place: only those are put back
  let done = 0;
  try {
    for (const step of steps) if (step.text !== null) ops.write(step.temp, step.text);
    for (const step of steps) {
      if (step.text === null) ops.remove(step.file);
      else ops.rename(step.temp, step.file);
      done += 1;
    }
  } catch (error) {
    throw rolledBack(error, restore(steps, done, ops));
  }
}

/** A step of the transaction: the file, its new text (`null`: deleted), its temporary file, its text before. */
interface Step {
  readonly file: string;
  readonly text: string | null;
  readonly temp: string;
  readonly was: string | undefined;
}

/** Runs `undo`; its failure is returned, never thrown, so the next undo still runs. */
function attempt(undo: () => void): readonly unknown[] {
  try {
    undo();
    return [];
  } catch (failure) {
    return [failure];
  }
}

/**
 * Puts the first `done` steps back as they were (a created file removed, a modified or deleted one written again) and
 * removes every temporary file; each undo runs whatever the others did, and their failures are returned.
 */
function restore(steps: readonly Step[], done: number, ops: FileOps): readonly unknown[] {
  return [
    ...steps.slice(0, done).flatMap((step) =>
      attempt(() => {
        if (step.was === undefined) ops.remove(step.file);
        else ops.write(step.file, step.was);
      }),
    ),
    ...steps.flatMap((step) =>
      attempt(() => {
        ops.remove(step.temp);
      }),
    ),
  ];
}

/**
 * The error a failed transaction throws: the one that failed it, always; the undos that failed too ride on it as
 * `restoreFailures` (an `AggregateError` as its `cause` when it had none), so the tree is known not to be as it was.
 */
function rolledBack(error: unknown, failures: readonly unknown[]): unknown {
  if (failures.length > 0 && error instanceof Error) {
    Object.assign(error, { restoreFailures: failures });
    error.cause ??= new AggregateError(failures, "the rollback failed to restore some files");
  }
  return error;
}
