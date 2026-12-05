import { canonicalDigest, SurfaceError } from "../../trust/canonical.js";

/**
 * The dependency manifest of an eval replay (#863, decisions 26, 34, 40, 54 and 77): what a recorded step or a
 * recorded judge verdict rests on, as named digests. A part's name is a portable, forward-slash identifier — no
 * path, no drive, no separator of an OS — and a part's value is a digest the caller took from the primitives
 * that already exist (`sourceDigest` of the code with its closure, `promptIdentityDigest`, `modelIdentityDigest`,
 * the lockfile and `tsconfig` digests), never a second hashing of its own. So the manifest of one project is the
 * same bytes on macOS, Linux and Windows.
 *
 * What cannot be established — a knowledge base with neither `version` nor `fingerprint()`, a class with no source
 * digest, a transport the manifest cannot see — is `unpinned`: a manifest with any is never replayed, it runs live
 * and says why. Pure: nothing is read here.
 */

/** The version of the manifest's form; a change of what it covers is a new version. */
export const REPLAY_MANIFEST_VERSION = 1;

/** One dependency whose state a replay cannot vouch for, with why. */
export type UnpinnedParts = Readonly<Record<string, string>>;

/** What a replay entry rests on. */
export interface ReplayManifest {
  readonly version: typeof REPLAY_MANIFEST_VERSION;
  /** Dependency name → digest, in code-unit order of the name. */
  readonly parts: Readonly<Record<string, string>>;
  /** Dependency name → why its identity cannot be established; empty for a manifest that may be replayed. */
  readonly unpinned: UnpinnedParts;
}

/** A name that is the same on every OS: word characters, dots, dashes, `@`, `:`, `/` and single spaces; no `\`, no `..`, no leading `/`, no drive. */
const PORTABLE_NAME = /^[A-Za-z0-9_@<][A-Za-z0-9_.@:/<>#+ -]*$/u;

/** The name, when it is portable; a failure naming it otherwise (a path or a separator of an OS never enters a manifest). */
export function portablePartName(name: string): string {
  if (
    !PORTABLE_NAME.test(name) ||
    name.includes("..") ||
    name.includes("//") ||
    /^[A-Za-z]:/u.test(name)
  )
    throw new SurfaceError({
      path: `replay:${name}`,
      reason: "a manifest part's name is not portable",
    });
  return name;
}

const DIGEST = /^[0-9a-f]{64}$/u;

const sortedOf = <T>(record: Readonly<Record<string, T>>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * The manifest of `parts` and `unpinned`. A digest that is not a sha-256 in hex fails closed: a part that was
 * left empty must never hide a dependency.
 */
export function replayManifestOf(
  parts: Readonly<Record<string, string>>,
  unpinned: UnpinnedParts = {},
): ReplayManifest {
  for (const [name, digest] of Object.entries(parts)) {
    portablePartName(name);
    if (!DIGEST.test(digest))
      throw new SurfaceError({
        path: `replay:${name}`,
        reason: "a manifest part's digest is not a sha-256",
      });
  }
  for (const name of Object.keys(unpinned)) portablePartName(name);
  return { version: REPLAY_MANIFEST_VERSION, parts: sortedOf(parts), unpinned: sortedOf(unpinned) };
}

/** The digest of a manifest: the same for the same parts, whatever order they were given in. */
export const manifestDigestOf = (manifest: ReplayManifest): string =>
  canonicalDigest({
    version: manifest.version,
    parts: manifest.parts,
    unpinned: manifest.unpinned,
  });

/** Whether every dependency of the manifest is pinned: only such a manifest may be replayed. */
export const isReplayable = (manifest: ReplayManifest): boolean =>
  Object.keys(manifest.unpinned).length === 0;

/** Why an entry does not stand for the manifest of now. */
export interface Invalidation {
  /** The part's name, as the manifest names it. */
  readonly part: string;
  readonly change: "changed" | "added" | "removed" | "unpinned";
  /** One line a person reads: `tool implementation changed: issue-refund-tool`. */
  readonly message: string;
}

const LABELS: Readonly<Record<string, string>> = {
  code: "code",
  tool: "tool implementation",
  guardrail: "guardrail",
  policy: "PII or guardrail policy",
  prompt: "prompt",
  model: "model settings",
  endpoint: "transport endpoint",
  core: "@agboss/core version",
  lockfile: "dependency lockfile",
  tsconfig: "tsconfig",
  rag: "knowledge-base data",
  mode: "tool eval mode",
  file: "file content",
  judge: "judge",
  input: "input",
};

const labelOf = (part: string): string => LABELS[part.split(":", 1)[0] ?? ""] ?? "dependency";

/** The part without its kind: `tool:issue-refund-tool` is `issue-refund-tool`. */
const subjectOf = (part: string): string =>
  part.includes(":") ? part.slice(part.indexOf(":") + 1) : part;

const lineOf = (part: string, change: Invalidation["change"], why?: string): string =>
  change === "unpinned"
    ? `${part} cannot be pinned (${why ?? "no identity"}): never replayed`
    : `${labelOf(part)} ${change}: ${subjectOf(part)}`;

/**
 * Why a recorded manifest is not the manifest of now, one entry per differing part in code-unit order; none when they
 * agree. A manifest of now that has an unpinned dependency is never replayed, whatever was recorded.
 */
export function invalidationsOf(
  recorded: ReplayManifest | undefined,
  now: ReplayManifest,
): readonly Invalidation[] {
  const found: Invalidation[] = Object.entries(now.unpinned).map(([part, why]) => ({
    part,
    change: "unpinned",
    message: lineOf(part, "unpinned", why),
  }));
  if (recorded === undefined) return found;
  const names = new Set([...Object.keys(recorded.parts), ...Object.keys(now.parts)]);
  for (const part of [...names].sort()) {
    const before = recorded.parts[part];
    const after = now.parts[part];
    if (before === after) continue;
    const change = before === undefined ? "added" : after === undefined ? "removed" : "changed";
    found.push({ part, change, message: lineOf(part, change) });
  }
  return found;
}

/** The reasons as one line. */
export const invalidationText = (list: readonly Invalidation[]): string =>
  list.map((one) => one.message).join("; ");
