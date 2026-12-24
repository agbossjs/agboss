import type { Edit } from "./edits.js";
import type { SymbolReference } from "./symbol-refs.js";

/**
 * The edits that rename a component's class and every reference to it (#1625), from references found by the TypeScript
 * language service over the project's files as the workspace holds them (`findRenameLocations`). Nothing is written.
 */
export function renameEdits(
  refs: readonly SymbolReference[],
  newClassName: string,
): readonly Edit[] {
  return refs.map((ref) => ({
    file: ref.file,
    start: ref.start,
    end: ref.end,
    text: `${ref.prefixText}${newClassName}${ref.suffixText}`,
  }));
}
