import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CliError } from "../cli/errors.js";

/**
 * The project as it would be after a refactor (#1625): the files read from disk, the edits made in memory.
 * Nothing touches the disk until `transaction.ts` applies the result; a refactor that fails leaves the tree as it
 * was because it never wrote to it.
 */
/** The real path of `path`, or, when it does not exist yet, of its deepest existing folder with the rest after it. */
function realOf(path: string): string {
  const rest: string[] = [];
  let at = resolve(path);
  while (!existsSync(at) && dirname(at) !== at) {
    rest.unshift(at.slice(dirname(at).length + 1));
    at = dirname(at);
  }
  return resolve(realpathSync(at), ...rest);
}

export class VirtualWorkspace {
  /** The project path → its new text; `null` is a deleted file. */
  private readonly edits = new Map<string, string | null>();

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
    const from = relative(realOf(this.root), realOf(join(this.root, path)));
    if (isAbsolute(path) || from === ".." || from.startsWith("..") || isAbsolute(from))
      throw new CliError(
        "usage",
        "refactor.path-outside",
        `${JSON.stringify(path)} is outside the project: nothing was written`,
      );
  }

  write(path: string, text: string): void {
    this.inside(path);
    this.edits.set(path, text);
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
