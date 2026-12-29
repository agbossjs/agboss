import { CliError } from "../cli/errors.js";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/** Two scripts under one name would drop one of them: `scaffold.conflict` (exit 4). */
function refuseTakenKey(scripts: readonly (readonly [string, string])[]): void {
  const keys = scripts.map(([key]) => key);
  const taken = keys.find((key, at) => keys.indexOf(key) !== at);
  if (taken !== undefined)
    throw new CliError(
      "conflict",
      "scaffold.conflict",
      `package.json already has a script named ${taken}; nothing was written`,
    );
}

/**
 * The scripts of `package.json` that name a moved file or the component, in a key or a command, renamed with it;
 * the file, when any did. `write: false` only looks. A name that is a part of a longer one or of a path is not the name.
 */
export function renameInScripts(
  workspace: VirtualWorkspace,
  moves: ReadonlyMap<string, string>,
  oldName: string,
  newName: string,
  write: boolean,
): readonly string[] {
  const text = workspace.read("package.json");
  if (text === undefined) return [];
  const pkg = JSON.parse(text) as { scripts?: Readonly<Record<string, string>> };
  const escaped = oldName.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&");
  const word = new RegExp(`(?<![\\w./-])${escaped}(?![\\w./-])`, "gu");
  const renamed = (value: string): string =>
    [...moves]
      .reduce((next, [from, to]) => next.replaceAll(from, to), value)
      .replace(word, () => newName);
  const before = Object.entries(pkg.scripts ?? {});
  const after = before.map(([key, value]) => [renamed(key), renamed(value)] as const);
  if (JSON.stringify(after) === JSON.stringify(before)) return [];
  if (write) {
    refuseTakenKey(after);
    const next = { ...pkg, scripts: Object.fromEntries(after) };
    const indent = /^[ \t]+(?=")/mu.exec(text)?.[0] ?? 2;
    workspace.write("package.json", `${JSON.stringify(next, null, indent)}\n`);
  }
  return ["package.json"];
}
