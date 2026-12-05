import {
  canonicalDigest,
  canonicalJson,
  sha256Hex,
  SURFACE_FORMAT_VERSION,
  type CanonicalOptions,
} from "./canonical.js";

/**
 * A protected surface (#1466, ADR-0038): everything that can change the gate's verdict about one item,
 * as named parts, each the digest of its meaning, and one hash over the lot. The parts are what
 * `eval surfaces` shows and what a reviewer is told changed; the hash is what a signature binds.
 * A part that an item does not have is absent, never an empty one, so a feature added later does not
 * change the hash of an item that does not use it.
 */

/** The kinds of protected item. */
export enum SurfaceKind {
  Case = "case",
  SuitePolicy = "suite-policy",
  Judge = "judge",
  ProjectPolicy = "project-policy",
  /** An intent change (#1449): what the task means for some cohorts, signed like any item. */
  IntentChange = "intent-change",
}

/** One protected item's surface. */
export interface Surface {
  readonly kind: SurfaceKind;
  /** The item: `case:<suite>/<case>`, `suite-policy:<suite>`, `judge:<judge>`, `intent-change:<workflow>/<id>` or `project-policy`; not part of the hash. */
  readonly itemId: string;
  readonly formatVersion: number;
  /** Part name → the digest of that part's meaning, sorted by name. */
  readonly parts: Readonly<Record<string, string>>;
  /** The hash a signature binds: the digest of the format version, the kind and the parts. */
  readonly hash: string;
  /**
   * The digest of the item's TypeScript source (a case, a suite's policy, a judge), read statically: the second hash a
   * signature of those kinds binds (#1467, ADR-0038), so a gate that runs none of the pull request's code can tell
   * the item changed. The CLI sets it; `surfaceOf` never does.
   */
  readonly sourceDigest?: string;
}

/** The item id of each kind. */
export const itemIdOf = {
  case: (suite: string, name: string): string => `case:${suite}/${name}`,
  suitePolicy: (suite: string): string => `suite-policy:${suite}`,
  judge: (judge: string): string => `judge:${judge}`,
  intentChange: (workflow: string, id: string): string => `intent-change:${workflow}/${id}`,
  projectPolicy: "project-policy",
} as const;

/** The surface of an item from its parts as values (each is digested); a part that is `undefined` is absent. */
export function surfaceOf(
  kind: SurfaceKind,
  itemId: string,
  parts: Readonly<Record<string, unknown>>,
  options: CanonicalOptions = {},
): Surface {
  const digests: Record<string, string> = {};
  for (const name of Object.keys(parts).sort())
    if (parts[name] !== undefined) digests[name] = canonicalDigest(parts[name], options);
  const hash = sha256Hex(canonicalJson({ format: SURFACE_FORMAT_VERSION, kind, parts: digests }));
  return { kind, itemId, formatVersion: SURFACE_FORMAT_VERSION, parts: digests, hash };
}

/** What changed between two part lists. */
export interface PartsDiff {
  readonly changed: readonly string[];
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

/** Which parts differ: the answer to "what changed since its last approval". */
export function diffParts(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): PartsDiff {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return {
    changed: names.filter((n) => n in before && n in after && before[n] !== after[n]),
    added: names.filter((n) => !(n in before) && n in after),
    removed: names.filter((n) => n in before && !(n in after)),
  };
}

/** Why a derived artifact does not match the surfaces it is read against. */
export enum BoundMismatch {
  /** The item's surface is not what the artifact was produced from. */
  Changed = "changed",
  /** The artifact has an item the current surfaces do not: it was removed. */
  Removed = "removed",
  /** The current surfaces have an item the artifact does not know. */
  Unbound = "unbound",
}

/** One surface a baseline or a score cache does not match. */
export interface BoundFinding {
  readonly itemId: string;
  readonly reason: BoundMismatch;
  readonly recorded?: string;
  readonly current?: string;
}

/**
 * Checks the surface hashes a derived artifact (a baseline section, a score cache) recorded against
 * the current ones (AC3): every mismatch, by item, sorted. Empty means the artifact is bound to what
 * is now.
 */
export function unmatchedSurfaces(
  recorded: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): readonly BoundFinding[] {
  const ids = [...new Set([...Object.keys(recorded), ...Object.keys(current)])].sort();
  const findings: BoundFinding[] = [];
  for (const itemId of ids) {
    const before = recorded[itemId];
    const now = current[itemId];
    if (before === now) continue;
    if (before === undefined)
      findings.push({ itemId, reason: BoundMismatch.Unbound, current: now });
    else if (now === undefined)
      findings.push({ itemId, reason: BoundMismatch.Removed, recorded: before });
    else findings.push({ itemId, reason: BoundMismatch.Changed, recorded: before, current: now });
  }
  return findings;
}

/** The message that names every surface that does not match; no value of a case, only item ids. */
export const unmatchedMessageOf = (what: string, findings: readonly BoundFinding[]): string =>
  `[eval.surface-mismatch] ${what} was produced from other surfaces: ${findings
    .map((one) => `${one.itemId} (${one.reason})`)
    .join(", ")}`;
