/**
 * The versions the skills sync compares (#999): `<major>.<minor>.<patch>[-prerelease]`, and the API
 * line a version belongs to (`major.minor`). A text that is not a version is `undefined` — the sync
 * then does not trust it and overwrites from the bundle.
 */

interface Parsed {
  readonly core: readonly [number, number, number];
  readonly pre: readonly string[];
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parse(text: string): Parsed | undefined {
  const found = VERSION.exec(text);
  if (found === null) return undefined;
  const [, major, minor, patch, pre] = found;
  return {
    core: [Number(major), Number(minor), Number(patch)],
    pre: pre === undefined ? [] : pre.split("."),
  };
}

/** The line of a version: `0.1.2` → `0.1`; undefined when it is not a version. */
export function apiLineOf(version: string): string | undefined {
  const parsed = parse(version);
  return parsed === undefined ? undefined : `${String(parsed.core[0])}.${String(parsed.core[1])}`;
}

const isNumeric = (part: string): boolean => /^\d+$/.test(part);

/** One prerelease identifier against another: numbers by value and before words, words by text. */
function compareIdentifier(one: string, two: string): number {
  if (one === two) return 0;
  if (isNumeric(one) && isNumeric(two)) return Number(one) < Number(two) ? -1 : 1;
  if (isNumeric(one) !== isNumeric(two)) return isNumeric(one) ? -1 : 1;
  return one < two ? -1 : 1;
}

function comparePre(a: readonly string[], b: readonly string[]): number {
  // no prerelease is greater than any prerelease
  if (a.length === 0 || b.length === 0) return Math.sign(b.length - a.length) || 0;
  for (let at = 0; at < Math.min(a.length, b.length); at += 1) {
    const found = compareIdentifier(a[at] ?? "", b[at] ?? "");
    if (found !== 0) return found;
  }
  return Math.sign(a.length - b.length);
}

/** Negative when `a` is older than `b`, positive when newer, 0 when equal; undefined when either is not a version. */
export function compareVersions(a: string, b: string): number | undefined {
  const [first, second] = [parse(a), parse(b)];
  if (first === undefined || second === undefined) return undefined;
  for (let at = 0; at < 3; at += 1) {
    const [one, two] = [first.core[at] ?? 0, second.core[at] ?? 0];
    if (one !== two) return one < two ? -1 : 1;
  }
  return comparePre(first.pre, second.pre);
}

/** `0.1.2+r3`: a version with the skills revision, as the CLI prints it. */
export const withRevision = (version: string, revision: number): string =>
  `${version}+r${String(revision)}`;
