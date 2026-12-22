import { posix } from "node:path";
import ts from "typescript";
import type { Edit } from "./edits.js";

/**
 * The relative paths a moved file leaves behind (#1625): every string literal of a file that is a relative path
 * to a file that moves (an import's `./old.agent.js`, a dynamic import, a `vi.mock`, a decorator's
 * `prompt: "./old.prompt.md"`), rewritten to the file's new place, from the file's own new place.
 */

/** A compiled extension and the source extension it stands for. */
const SOURCE_OF: Readonly<Record<string, string>> = {
  ".js": ".ts",
  ".mjs": ".mts",
  ".cjs": ".cts",
};

/** The project path a specifier names, and the source file it stands for (`./a.js` is `a.ts`; any other path stands for itself). */
function pathsOf(
  from: string,
  specifier: string,
): { readonly named: string; readonly source: string } {
  const named = posix.normalize(posix.join(posix.dirname(from), specifier));
  const ext = posix.extname(named);
  const swapped = SOURCE_OF[ext];
  const base = named.slice(0, named.length - ext.length);
  return { named, source: swapped === undefined ? named : `${base}${swapped}` };
}

/** Writes `to` as a specifier from `from`'s folder, keeping the compiled extension of `original`, if it had one. */
function specifierTo(from: string, to: string, original: string): string {
  const ext = SOURCE_OF[posix.extname(original)];
  const target =
    ext === undefined
      ? to
      : `${to.slice(0, to.length - posix.extname(to).length)}${posix.extname(original)}`;
  const relative = posix.relative(posix.dirname(from), target);
  return relative.startsWith(".") ? relative : `./${relative}`;
}

/** What a relative path written in the file at `oldPath` becomes when it is at `newPath`; nothing when it stays as it is. */
function nextSpecifier(
  oldPath: string,
  newPath: string,
  specifier: string,
  moves: ReadonlyMap<string, string>,
): string | undefined {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
  const { named, source } = pathsOf(oldPath, specifier);
  const movedTo = moves.get(named) ?? moves.get(source);
  const sameFolder = posix.dirname(oldPath) === posix.dirname(newPath);
  if (movedTo === undefined && sameFolder) return undefined;
  const next = specifierTo(newPath, movedTo ?? source, specifier);
  return next === specifier ? undefined : next;
}

/** The edits of `text` (the file at `oldPath`, which will be at `newPath`) that follow the moves of other files. */
export function specifierEdits(
  oldPath: string,
  newPath: string,
  text: string,
  moves: ReadonlyMap<string, string>,
): readonly Edit[] {
  const source = ts.createSourceFile(oldPath, text, ts.ScriptTarget.Latest, true);
  const edits: Edit[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      const next = nextSpecifier(oldPath, newPath, node.text, moves);
      if (next !== undefined)
        edits.push({
          file: oldPath,
          start: node.getStart() + 1,
          end: node.getEnd() - 1,
          text: next,
        });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edits;
}
