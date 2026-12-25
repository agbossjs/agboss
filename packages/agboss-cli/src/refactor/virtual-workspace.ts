import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { CliError } from "../cli/errors.js";
import { isInside } from "./inside.js";

/**
 * The project as it would be after a refactor (#1625): the files read from disk, the edits made in memory.
 * Nothing touches the disk until `transaction.ts` applies the result; a refactor that fails leaves the tree as it
 * was because it never wrote to it.
 */
export class VirtualWorkspace {
  /** The project path → its new text; `null` is a deleted file. */
  private readonly edits = new Map<string, string | null>();
  /** The permission bits a new file is written with, for the paths that asked for some. */
  private readonly modes = new Map<string, number>();

  constructor(readonly root: string) {}

  /** The file's text now (an edit, else the disk); `undefined` for a file that does not exist (or is deleted). */
  read(path: string): string | undefined {
    if (this.edits.has(path)) return this.edits.get(path) ?? undefined;
    const file = join(this.root, path);
    return existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  }

  exists(path: string): boolean {
    return this.read(path) !== undefined;
  }

  /** Refuses a path that is not inside the root: absolute, climbing out, or through a symlink that leaves. */
  private inside(path: string): void {
    if (isAbsolute(path) || !isInside(this.root, join(this.root, path)))
      throw new CliError(
        "usage",
        "refactor.path-outside",
        `${JSON.stringify(path)} is outside the project: nothing was written`,
      );
  }

  /** `mode`: the permission bits of the file if it is new; one that exists keeps its own. */
  write(path: string, text: string, mode?: number): void {
    this.inside(path);
    this.edits.set(path, text);
    if (mode !== undefined) this.modes.set(path, mode);
  }

  /** The permission bits asked for a new file; none: the process's default. */
  modeOf(path: string): number | undefined {
    return this.modes.get(path);
  }

  delete(path: string): void {
    this.inside(path);
    this.edits.set(path, null);
  }

  /** `from` becomes `to` with `text` (the moved file's text, edited or not). */
  move(from: string, to: string, text: string): void {
    this.delete(from);
    this.write(to, text);
  }

  /** What differs from the disk: created, modified and deleted project paths, sorted. */
  changes(): { created: string[]; modified: string[]; deleted: string[] } {
    const created: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    for (const [path, text] of this.edits) {
      const onDisk = existsSync(join(this.root, path))
        ? readFileSync(join(this.root, path), "utf8")
        : undefined;
      if (text === null) {
        if (onDisk !== undefined) deleted.push(path);
      } else if (onDisk === undefined) created.push(path);
      else if (onDisk !== text) modified.push(path);
    }
    return { created: created.sort(), modified: modified.sort(), deleted: deleted.sort() };
  }

  /** Every pending edit: the path and its text, `null` for a deletion. */
  entries(): readonly (readonly [string, string | null])[] {
    return [...this.edits];
  }
}
