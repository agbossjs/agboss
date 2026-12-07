import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { MANIFEST_FILE } from "./manifest-types.js";
import { BuildError, BuildCode } from "./build-error.js";

/**
 * Every regular file of a build's output directory but maps and declarations (#1461, decision 39): relative
 * path to the sha256 of its bytes — code (`.js`, `.mjs`, `.cjs`, `.ts`), and what changes what the code does
 * without being code: a `package.json`, a `.json` config, a `.node` addon, a `.wasm` module, a prompt file.
 * `signers.jsonl` and the manifest are the build's own. A symbolic link is refused (it could point out of the
 * directory the manifest vouches for) and so is a `node_modules` inside it: the installed tree is the
 * lockfile's, never part of the attested output.
 */

const DECLARATION = /\.d\.[cm]?ts$|\.map$/;
const SKIPPED_FILES = new Set([MANIFEST_FILE, "signers.jsonl"]);

const isInventoried = (name: string): boolean =>
  !DECLARATION.test(name) && !SKIPPED_FILES.has(name);

async function walk(root: string, directory: string, found: Record<string, string>): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const relative = path.relative(root, full).split(path.sep).join("/");
    if ((await lstat(full)).isSymbolicLink())
      throw new BuildError(
        BuildCode.SymbolicLink,
        `${relative} is a symbolic link in the output directory`,
      );
    if (entry.isDirectory()) {
      if (entry.name === "node_modules")
        throw new BuildError(
          BuildCode.NodeModulesInOutput,
          `${relative} is inside the output directory`,
        );
      await walk(root, full, found);
    } else if (entry.isFile() && isInventoried(entry.name)) {
      found[relative] = createHash("sha256")
        .update(await readFile(full))
        .digest("hex");
    }
  }
}

/** The inventory of `directory`, its keys in sorted order. */
export async function inventoryOf(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  await walk(directory, directory, found);
  const digestOf = (name: string): string =>
    // Stryker disable next-line StringLiteral: equivalent: every key of `found` has its digest
    found[name] ?? "";
  return Object.fromEntries(
    Object.keys(found)
      .sort()
      .map((name) => [name, digestOf(name)]),
  );
}

/** How a directory differs from an inventory: the names only, never a content. */
export interface InventoryDifference {
  readonly modified: readonly string[];
  readonly missing: readonly string[];
  readonly unexpected: readonly string[];
}

export const differenceOf = (
  sealed: Readonly<Record<string, string>>,
  live: Readonly<Record<string, string>>,
): InventoryDifference => ({
  modified: Object.keys(sealed).filter(
    (name) => Object.hasOwn(live, name) && live[name] !== sealed[name],
  ),
  missing: Object.keys(sealed).filter((name) => !Object.hasOwn(live, name)),
  unexpected: Object.keys(live).filter((name) => !Object.hasOwn(sealed, name)),
});

export const isSame = (difference: InventoryDifference): boolean =>
  difference.modified.length + difference.missing.length + difference.unexpected.length === 0;
