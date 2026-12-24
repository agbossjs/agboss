import { posix } from "node:path";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * The files that go with a component when it is renamed (#1625): its own source (`<stem>.<kind>.ts`), its prompt next
 * to it (`<stem>.prompt.md`, `<stem>.<kind>.prompt.md`) and its tests (`<stem>.<kind>.test.ts`, anywhere under
 * `src/` or `tests/`), each named by the new stem. A file already at the new name is a conflict, never overwritten.
 */

/** The project files that go with the component; when `importingFiles` is given, only test files referencing its symbol match. */
export function moveCandidates(
  all: readonly string[],
  componentFile: string,
  oldStem: string,
  kind: string,
  importingFiles?: ReadonlySet<string>,
): readonly string[] {
  const folder = posix.dirname(componentFile);
  return all.filter((path) => {
    const name = posix.basename(path);
    const sibling = posix.dirname(path) === folder;
    if (path === componentFile) return true;
    if (sibling && (name === `${oldStem}.prompt.md` || name === `${oldStem}.${kind}.prompt.md`))
      return true;
    const isTest = name === `${oldStem}.${kind}.test.ts` || name === `${oldStem}.${kind}.test.tsx`;
    return isTest && (importingFiles === undefined || importingFiles.has(path));
  });
}

/** `old` → `new`, the stem of the file's name replaced when it starts with `<oldStem>.`. */
export const renamedPath = (path: string, oldStem: string, newStem: string): string => {
  const base = posix.basename(path);
  return base.startsWith(`${oldStem}.`)
    ? posix.join(posix.dirname(path), `${newStem}${base.slice(oldStem.length)}`)
    : path;
};

/** The moves as a map from the old project path to the new; a target that is already a file is listed in `conflicts`. */
export function planMoves(
  workspace: VirtualWorkspace,
  candidates: readonly string[],
  oldStem: string,
  newStem: string,
): { readonly moves: ReadonlyMap<string, string>; readonly conflicts: readonly string[] } {
  const moves = new Map<string, string>();
  const conflicts: string[] = [];
  for (const path of candidates) {
    const next = renamedPath(path, oldStem, newStem);
    if (next === path) continue;
    if (workspace.exists(next)) conflicts.push(next);
    moves.set(path, next);
  }
  return { moves, conflicts };
}
