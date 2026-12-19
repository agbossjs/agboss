import { posix } from "node:path";
import ts from "typescript";
import type { Edit } from "./edits.js";

/**
 * The relative paths a moved file leaves behind (#1625): every string literal of a file that is a relative path
 * to a file that moves (an import's `./old.agent.js`, a dynamic import, a `vi.mock`, a decorator's
 * `prompt: "./old.prompt.md"`), rewritten to the file's new place, from the file's own new place.
 */

/** The source file a specifier names, as a project path: `./a.js` is `a.ts` (the project writes the compiled name). */
function candidates(from: string, specifier: string): readonly string[] {
  const joined = posix.normalize(posix.join(posix.dirname(from), specifier));
  return /\.[cm]?js$/u.test(joined) ? [joined, joined.replace(/\.([cm]?)js$/u, ".$1ts")] : [joined];
}

/** Writes `to` as a specifier from `from`'s folder, keeping the extension style of `original`. */
function specifierTo(from: string, to: string, original: string): string {
  const compiled = /\.[cm]?js$/u.test(original);
  const target = compiled ? to.replace(/\.([cm]?)ts$/u, ".$1js") : to;
  const relative = posix.relative(posix.dirname(from), target);
  return relative.startsWith(".") ? relative : `./${relative}`;
}

/** The edits of `text` (the file at `oldPath`, which will be at `newPath`) that follow the moves of other files. */
export function specifierEdits(
  oldPath: string,
  newPath: string,
  text: string,
  moves: ReadonlyMap<string, string>,
): readonly Edit[] {
  const source = ts.createSourceFile(oldPath, text, ts.ScriptTarget.Latest, true);
  const sameFolder = posix.dirname(oldPath) === posix.dirname(newPath);
  const edits: Edit[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) &&
      (node.text.startsWith("./") || node.text.startsWith("../"))
    ) {
      const names = candidates(oldPath, node.text);
      const movedTo = names.map((name) => moves.get(name)).find((one) => one !== undefined);
      if (movedTo !== undefined || !sameFolder) {
        const target = movedTo ?? names.find((name) => name.endsWith(".ts")) ?? names[0] ?? "";
        const next = specifierTo(newPath, target, node.text);
        if (next !== node.text)
          edits.push({
            file: oldPath,
            start: node.getStart() + 1,
            end: node.getEnd() - 1,
            text: next,
          });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edits;
}
