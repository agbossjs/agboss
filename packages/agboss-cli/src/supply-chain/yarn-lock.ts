import {
  isScopeAlias,
  npmAliasTarget,
  sha512IntegrityOf,
  type LockedPackage,
} from "./lockfile-types.js";

/**
 * `yarn.lock` of Yarn Classic (#1485): blocks of `"<name>@<range>", …:` with `version`, `resolved` and
 * `integrity`. Yarn Berry's `__metadata:` format is outside 0.1.2. The lockfile says nothing of development
 * dependencies, so `developmentOnly` is decided by `package.json` alone, in the caller.
 */

/** The quoted or bare value after a field name on a block's line, or undefined. */
function valueOf(line: string, field: string): string | undefined {
  const prefix = `  ${field} `;
  if (!line.startsWith(prefix)) return undefined;
  return line.slice(prefix.length).replace(/^"|"$/gu, "");
}

/** One selector of a header: the name it gives, and whether it puts one package under another's name. */
function oneSelector(
  selector: string,
): { readonly name: string; readonly alias: boolean } | undefined {
  const text = selector.trim().replace(/^"|"$/gu, "");
  const at = text.indexOf("@", 1);
  if (at === -1) return undefined;
  const path = text.slice(0, at);
  const target = npmAliasTarget(text.slice(at + 1));
  if (target === undefined) return { name: path, alias: false };
  // `foo@npm:@agboss/core@^0.1.0` is the package it names under another name; `@agboss/core@npm:evil@^1` is another one under ours
  return { name: path.startsWith("@agboss/") ? path : target, alias: isScopeAlias(path, target) };
}

/** The name a block's header gives, and whether any of its selectors is an alias. */
function selectorOf(
  header: string,
): { readonly name: string; readonly alias: boolean } | undefined {
  const all = header.split(",").flatMap((one) => oneSelector(one) ?? []);
  const [first] = all;
  if (first === undefined) return undefined;
  const inScope = all.find((one) => one.name.startsWith("@agboss/")) ?? first;
  return { name: inScope.name, alias: all.some((one) => one.alias) };
}

/** Whether a classic lockfile's text is of Yarn Berry. */
export const isBerryLock = (text: string): boolean => /^__metadata:/mu.test(text);

/** A block being read. */
interface Block {
  name: string;
  version: string;
  resolved: string;
  integrity: string;
  alias: boolean;
}

const lockedOf = (block: Block): LockedPackage => ({
  name: block.name,
  version: block.version,
  integrity: sha512IntegrityOf(block.integrity),
  source: block.alias ? "alias" : /^https?:\/\//u.test(block.resolved) ? "registry" : "local",
  developmentOnly: false,
});

/** The block a header line opens, when it is one of the scope's. */
function openedBy(line: string): Block | undefined {
  const selector = line.endsWith(":") ? selectorOf(line.slice(0, -1)) : undefined;
  if (selector?.name.startsWith("@agboss/") !== true) return undefined;
  return {
    name: selector.name,
    version: "",
    // Stryker disable next-line StringLiteral: equivalent: no text but a tarball URL makes a block a registry one
    resolved: "",
    // Stryker disable next-line StringLiteral: equivalent: no text but a sha512 is an integrity
    integrity: "",
    alias: selector.alias,
  };
}

/** Whether a line starts a block: not indented, not a comment; a blank line ends the block before it. */
const isHeader = (line: string): boolean => !line.startsWith(" ") && !line.startsWith("#");

/** The `@agboss/*` blocks of a Yarn Classic lockfile. */
export function yarnLockPackages(text: string): readonly LockedPackage[] {
  const packages: LockedPackage[] = [];
  let current: Block | undefined;
  for (const line of text.split(/\r?\n/u)) {
    if (isHeader(line)) {
      if (current !== undefined) packages.push(lockedOf(current));
      current = openedBy(line);
    } else if (current !== undefined) {
      current.version = valueOf(line, "version") ?? current.version;
      current.resolved = valueOf(line, "resolved") ?? current.resolved;
      current.integrity = valueOf(line, "integrity") ?? current.integrity;
    }
  }
  if (current !== undefined) packages.push(lockedOf(current));
  return packages;
}
